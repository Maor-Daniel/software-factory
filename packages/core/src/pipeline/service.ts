import { stat } from "node:fs/promises";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import type { LedgerRecord } from "../missions/firstmate/records";
import { recordsFromSnapshotRow } from "../missions/firstmate/snapshot";
import type { MissionRunner, PreflightCheck } from "../missions/types";
import { listProjects } from "../projects";
import { buildWorkspaceIndex, listReferences, referenceFilePath } from "../references";
import type { Project, Reference } from "../schemas";
import { storeDirFor, type SkillsContext } from "../skills/scope";
import { readSkillMeta } from "../skills/inventory";
import { type Attention, attentionFor } from "./attention";
import { type BriefReference, buildBrief } from "./brief";
import { type DeliveryMode, type Effect, type PendingAsk, deriveFromLedger } from "./derive";
import { foldEvents } from "./engine";
import {
  type NewItem,
  appendStageEvents,
  createItem,
  findItem,
  itemQueueKey,
  listItems,
  readItemFile,
  readStageEvents,
  readStagesConfig,
  serial,
  writeItemFile,
} from "./items";
import { type ItemState, type StageEvent, type StageId, type WorkItem, parseTaskId, taskIdFor } from "./types";

/** What the worker is told once its build is finished and the no-mistakes gate has to run. */
export const NUDGE_GATE_TEXT =
  "Your build is finished. Run /no-mistakes on your branch now and escalate every ask-user finding as needs-decision. Never pass --yes.";

export interface ItemSummary {
  id: string;
  project: string;
  title: string;
  created_at: string;
  current: StageId | null;
  stages: ItemState["stages"];
  pr: string | null;
  stopped: boolean;
  /** What this item needs from a person, if anything. Factory-written labels only. */
  attention: Attention | null;
}

export interface ItemView {
  item: WorkItem;
  state: ItemState;
  /** Facts the factory recorded. Never contains a worker's verbatim text. */
  events: StageEvent[];
  plan: string | null;
  /**
   * What the worker is waiting to be told, while a stage needs a human. Verbatim worker text (clipped and cleaned), kept in memory only:
   * it rides this response and nothing else, never an event, summary, export or log.
   */
  ask: AskView | null;
}

export interface AskView {
  kind: PendingAsk["kind"];
  text: string;
  /** Unix seconds when the worker asked. */
  at: number;
}

export interface PipelineEvent {
  type: "item.created" | "item.updated";
  data: { id: string; project: string };
}

export interface PipelineDeps {
  home: FactoryHome;
  runner: MissionRunner;
  /** Where the global skill folder is, for reading skill descriptions into briefs. */
  globalSkillsDir: string;
  publish?: (event: PipelineEvent) => void;
}

function summarize(item: WorkItem, state: ItemState): ItemSummary {
  return {
    id: item.id,
    project: item.project,
    title: item.title,
    created_at: item.created_at,
    current: state.current,
    stages: state.stages,
    pr: state.pr,
    stopped: state.stopped,
    attention: attentionFor(state),
  };
}

/**
 * Runs work items through the pipeline: dispatches missions when stages start, turns ledger records into stage events,
 * and performs the side effects those transitions call for. Every transition goes through the stage rules in engine.ts.
 */
export class PipelineService {
  private readonly items = new Map<string, WorkItem>();
  /** One open ask per item (one worker, one stage). Memory only, rebuilt from the snapshot after a restart. */
  private readonly asks = new Map<string, PendingAsk>();
  /** The ask the user already answered. A snapshot replay of the same ask must not bring it back until the worker moves on. */
  private readonly answered = new Map<string, Pick<PendingAsk, "kind" | "text">>();

  constructor(private readonly deps: PipelineDeps) {}

  private get home(): FactoryHome {
    return this.deps.home;
  }

  private publish(item: WorkItem, type: PipelineEvent["type"] = "item.updated"): void {
    this.deps.publish?.({ type, data: { id: item.id, project: item.project } });
  }

  private async project(name: string): Promise<Project> {
    const project = (await listProjects(this.home)).find((p) => p.name === name);
    if (!project) throw new FactoryError("project-invalid", `Unknown project: ${name}`);
    return project;
  }

  private async load(id: string): Promise<WorkItem> {
    const cached = this.items.get(id);
    if (cached) return cached;
    const item = await findItem(this.home, id);
    this.items.set(id, item);
    return item;
  }

  private async view(item: WorkItem): Promise<ItemView> {
    const config = await readStagesConfig(this.home);
    const events = await readStageEvents(this.home, item);
    const state = foldEvents(config, events);
    return { item, state, events, plan: await readItemFile(this.home, item, "plan.md"), ask: this.askFor(item.id, state) };
  }

  /** The held ask, only while a stage is waiting for a human without a gate decision. Anything older is stale. */
  private askFor(id: string, state: ItemState): AskView | null {
    const waiting = Object.values(state.stages).some((s) => s.status === "needs-human" && !s.gate_key);
    if (!waiting) {
      this.asks.delete(id);
      this.answered.delete(id);
      return null;
    }
    const ask = this.asks.get(id);
    if (!ask) return null;
    return { kind: ask.kind, text: ask.text, at: ask.at };
  }

  async preflight(): Promise<PreflightCheck[]> {
    return this.deps.runner.preflight();
  }

  // ---- reading --------------------------------------------------------------------------------------------------

  async list(project?: string): Promise<ItemSummary[]> {
    const config = await readStagesConfig(this.home);
    const out: ItemSummary[] = [];
    for (const item of await listItems(this.home, project)) {
      this.items.set(item.id, item);
      out.push(summarize(item, foldEvents(config, await readStageEvents(this.home, item))));
    }
    return out;
  }

  async get(id: string): Promise<ItemView> {
    return this.view(await this.load(id));
  }

  // ---- commands -------------------------------------------------------------------------------------------------

  async create(input: NewItem): Promise<ItemView> {
    const project = await this.project(input.project);
    if (project.delivery_mode === "local-only") {
      throw new FactoryError("pipeline-invalid", "Projects in local-only mode have no PR stages, which the pipeline does not support yet");
    }
    const item = await createItem(this.home, input);
    this.items.set(item.id, item);
    this.publish(item, "item.created");
    return this.view(item);
  }

  /** Start the Plan stage: a scout reads the repo and writes a plan. */
  async start(id: string): Promise<ItemView> {
    const item = await this.load(id);
    return serial(itemQueueKey(this.home, id), async () => {
      const state = foldEvents(await readStagesConfig(this.home), await readStageEvents(this.home, item));
      const plan = state.stages.plan;
      if (state.stopped || (plan.status !== "pending" && plan.status !== "failed")) {
        throw new FactoryError("pipeline-invalid", `The plan has already started (${plan.status})`);
      }
      const task = taskIdFor(item.id, "plan");
      await this.dispatch(item, "plan", task);
      await appendStageEvents(this.home, item, [{ type: "stage.status", stage: "plan", status: "running", task, detail: "Scout is writing the plan" }]);
      this.publish(item);
      return this.view(item);
    });
  }

  /** Approve the stage that is waiting for a human. Approving Build starts the worker, and approving Merge merges the PR. */
  async approve(id: string, stage: StageId): Promise<ItemView> {
    const item = await this.load(id);
    return serial(itemQueueKey(this.home, id), async () => {
      await appendStageEvents(this.home, item, [{ type: "approval", stage, decision: "approved" }], { strict: true });

      if (stage === "build") {
        const task = taskIdFor(item.id, "build");
        // If the worker cannot start, the stage stays approved and waiting, so approving again retries.
        await this.dispatch(item, "build", task);
        await appendStageEvents(this.home, item, [{ type: "stage.status", stage: "build", status: "running", task, detail: "Worker is building" }]);
      } else if (stage === "merge") {
        await this.merge(item);
      }
      this.publish(item);
      return this.view(item);
    });
  }

  async reject(id: string, stage: StageId, reason?: string): Promise<ItemView> {
    const item = await this.load(id);
    return serial(itemQueueKey(this.home, id), async () => {
      await appendStageEvents(this.home, item, [{ type: "approval", stage, decision: "rejected", reason }], { strict: true });
      this.publish(item);
      return this.view(item);
    });
  }

  /** Take a rejection back: the rejected stage waits for approval again. */
  async reopen(id: string, stage: StageId): Promise<ItemView> {
    const item = await this.load(id);
    return serial(itemQueueKey(this.home, id), async () => {
      await appendStageEvents(this.home, item, [{ type: "approval", stage, decision: "reopened" }], { strict: true });
      this.publish(item);
      return this.view(item);
    });
  }

  /** Record something the factory did, in words the factory wrote, so the item's timeline shows it. */
  async note(id: string, text: string): Promise<void> {
    const item = await this.load(id);
    await serial(itemQueueKey(this.home, id), () => appendStageEvents(this.home, item, [{ type: "note", text: text.slice(0, 500) }]));
    this.publish(item);
  }

  /**
   * Send the worker a message. With `answersGate`, it is delivered as the answer to the open gate decision.
   * With `answersAsk`, it is delivered as the answer to the question the worker asked, closing its ledger key when it opened one.
   */
  async steer(id: string, text: string, opts: { answersGate?: boolean; answersAsk?: boolean } = {}): Promise<void> {
    if (opts.answersGate && opts.answersAsk) throw new FactoryError("pipeline-invalid", "A message answers either the gate or the worker's question, not both");
    const { task, state } = await this.activeTask(id);
    let resolveKey = opts.answersGate ? (state.stages.gate.gate_key ?? undefined) : undefined;
    if (opts.answersGate && !resolveKey) throw new FactoryError("pipeline-invalid", "No gate decision is waiting for an answer");
    if (opts.answersAsk) {
      const ask = this.askFor(id, state);
      if (!ask) throw new FactoryError("pipeline-invalid", "The worker is not waiting for an answer");
      resolveKey = this.asks.get(id)?.key ?? undefined;
      text = `Answer from the captain to your question: ${text}`;
    }
    await this.deps.runner.steer(task, text, { resolveKey });
    if (opts.answersAsk) {
      const held = this.asks.get(id);
      if (held) this.answered.set(id, { kind: held.kind, text: held.text });
      this.asks.delete(id);
      this.publish(await this.load(id));
    }
  }

  async peek(id: string, lines?: number): Promise<string> {
    return this.deps.runner.peek((await this.activeTask(id)).task, lines);
  }

  async control(id: string, action: "interrupt" | "exit" | "relaunch"): Promise<void> {
    await this.deps.runner.control((await this.activeTask(id)).task, action);
  }

  /** The firstmate task currently doing the item's work. */
  private async activeTask(id: string): Promise<{ task: string; state: ItemState }> {
    const item = await this.load(id);
    const state = foldEvents(await readStagesConfig(this.home), await readStageEvents(this.home, item));
    const stage = state.current;
    const role = stage === "plan" ? "plan" : "build";
    const task = (stage && state.stages[stage].task) || taskIdFor(item.id, role);
    if (!stage || state.stages[stage].status === "pending" || state.stages[stage].status === "awaiting-approval") {
      throw new FactoryError("pipeline-invalid", "No worker is running for this item yet");
    }
    return { task, state };
  }

  // ---- dispatch and effects -------------------------------------------------------------------------------------

  private async dispatch(item: WorkItem, role: "plan" | "build", task: string): Promise<void> {
    const project = await this.project(item.project);
    const references = await this.referencesFor(item);
    const skills = await this.skillsFor(item, project);
    const plan = role === "build" ? await readItemFile(this.home, item, "plan.md") : null;
    const { taskText, specText } = buildBrief({ item, role, references, skills, plan });
    await writeItemFile(this.home, item, "brief.md", `${taskText}\n\n---\n\n${specText}\n`);
    try {
      await this.deps.runner.dispatch({ task, role, project, taskText, specText });
    } catch (err) {
      await appendStageEvents(this.home, item, [{ type: "note", text: `Could not start the ${role === "plan" ? "scout" : "worker"} (${err instanceof FactoryError ? err.code : "error"})` }]);
      throw err;
    }
  }

  private async referencesFor(item: WorkItem): Promise<BriefReference[]> {
    if (item.references.length === 0) return [];
    const all = new Map((await listReferences(this.home)).map((r) => [r.id, r]));
    const present = async (rel: string | undefined) => {
      if (!rel) return null;
      try {
        const abs = referenceFilePath(this.home, rel);
        return (await stat(abs)).isFile() ? abs : null;
      } catch {
        return null;
      }
    };
    const out: BriefReference[] = [];
    for (const id of item.references) {
      const ref = all.get(id);
      if (ref?.tree === true) out.push({ ...ref, file_path: referenceFilePath(this.home, ref.id), index: await buildWorkspaceIndex(this.home, ref) });
      else if (ref) out.push({ ...ref, file_path: await present(ref.file), thumb_path: await present(ref.thumb) });
    }
    return out;
  }

  private async skillsFor(item: WorkItem, project: Project) {
    const ctx: SkillsContext = { home: this.home, globalDir: this.deps.globalSkillsDir };
    const out: { name: string; description: string | null }[] = [];
    for (const name of item.skills) {
      for (const scope of [{ kind: "project", project: project.name }, { kind: "global" }] as const) {
        const meta = await readSkillMeta(`${storeDirFor(ctx, scope)}/${name}`, name);
        if (meta) {
          out.push({ name, description: meta.description });
          break;
        }
      }
    }
    return out;
  }

  private async merge(item: WorkItem): Promise<void> {
    const state = foldEvents(await readStagesConfig(this.home), await readStageEvents(this.home, item));
    const pr = state.pr;
    const task = state.stages.pr_ci.task ?? taskIdFor(item.id, "build");
    if (!pr) throw new FactoryError("pipeline-invalid", "There is no PR to merge");
    await appendStageEvents(this.home, item, [{ type: "stage.status", stage: "merge", status: "running", task, detail: "Merging the PR" }]);
    try {
      await this.deps.runner.prMerge(task, pr);
    } catch (err) {
      // Back to waiting for approval, so a human can look and try again.
      await appendStageEvents(this.home, item, [
        { type: "stage.status", stage: "merge", status: "failed", task, detail: "The merge failed" },
        { type: "stage.status", stage: "merge", status: "awaiting-approval", detail: "The merge failed. Approve to try again" },
      ]);
      throw err;
    }
  }

  private async runEffect(item: WorkItem, effect: Effect): Promise<void> {
    try {
      if (effect.type === "save-plan") {
        const report = await this.deps.runner.readReport(effect.task);
        if (report) await writeItemFile(this.home, item, "plan.md", report);
      } else if (effect.type === "nudge-gate") {
        await this.deps.runner.steer(effect.task, NUDGE_GATE_TEXT);
      } else {
        await this.deps.runner.prCheck(effect.task, effect.pr);
      }
    } catch {
      const failure: Record<Effect["type"], { stage: StageId; detail: string }> = {
        "save-plan": { stage: "plan", detail: "The plan was written but could not be read" },
        "nudge-gate": { stage: "gate", detail: "Could not ask the worker to start the gate. Send it a message from here" },
        "pr-check": { stage: "pr_ci", detail: "Could not register the PR with firstmate. Check it on GitHub" },
      };
      const f = failure[effect.type];
      await appendStageEvents(this.home, item, [{ type: "stage.status", stage: f.stage, status: "needs-human", task: effect.task, detail: f.detail }]);
    }
  }

  // ---- following firstmate ---------------------------------------------------------------------------------------

  /**
   * Fold ledger records into stage events. Records for tasks that are not this factory's are ignored, and replaying a record
   * that was already handled changes nothing.
   */
  async handleRecords(records: LedgerRecord[]): Promise<void> {
    const touched = new Map<string, WorkItem>();
    for (const rec of records) {
      const ref = parseTaskId(rec.task);
      if (!ref) continue;
      let item: WorkItem;
      try {
        item = await this.load(ref.itemId);
      } catch (err) {
        if (err instanceof FactoryError && err.code === "item-not-found") continue;
        throw err;
      }
      const mode = (await this.project(item.project).catch(() => null))?.delivery_mode ?? "no-mistakes";

      const effects = await serial(itemQueueKey(this.home, item.id), async () => {
        const config = await readStagesConfig(this.home);
        const state = foldEvents(config, await readStageEvents(this.home, item));
        const derived = deriveFromLedger({ config, mode: mode as DeliveryMode }, state, ref.role, rec);
        if (derived.ask?.action === "set") {
          // A snapshot replay has no key and a new timestamp. When it says what is already held, keep the original key and time.
          const held = this.asks.get(item.id);
          const same = held && held.kind === derived.ask.ask.kind && held.text === derived.ask.ask.text;
          const done = this.answered.get(item.id);
          const replayOfAnswered = done && done.kind === derived.ask.ask.kind && done.text === derived.ask.ask.text;
          if (!replayOfAnswered) this.asks.set(item.id, same ? held : derived.ask.ask);
        }
        else if (derived.ask?.action === "clear") {
          this.asks.delete(item.id);
          this.answered.delete(item.id);
        }
        const { written } = await appendStageEvents(this.home, item, derived.events);
        return written.length > 0 ? derived.effects : [];
      });
      if (effects.length > 0) touched.set(item.id, item);
      for (const effect of effects) await this.runEffect(item, effect);
      touched.set(item.id, item);
    }
    for (const item of touched.values()) this.publish(item);
  }

  /** Heal anything the ledger dropped by replaying what the snapshot says through the same logic. */
  async reconcile(): Promise<{ tasks: number }> {
    const snapshot = await this.deps.runner.snapshot();
    const records = snapshot.tasks.flatMap((row) => (parseTaskId(row.id) ? recordsFromSnapshotRow(row) : []));
    await this.handleRecords(records);
    return { tasks: snapshot.tasks.length };
  }
}
