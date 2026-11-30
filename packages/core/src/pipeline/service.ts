import { mkdir, rename, stat } from "node:fs/promises";
import { chooseDialogOption } from "../claude/choose";
import { type ScreenDialog, parseScreenDialog } from "../claude/screen";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { parseGithubRepo } from "../activity/repo";
import type { LedgerRecord } from "../missions/firstmate/records";
import { type FleetSnapshot, recordsFromSnapshotRow } from "../missions/firstmate/snapshot";
import type { Board } from "../missions/firstmate/board";
import type { CleanupResult } from "../missions/cleanup";
import type { TidyOutcome, TidyReason } from "../missions/housekeeping";
import type { MissionRunner, PreflightCheck } from "../missions/types";
import { listProjects } from "../projects";
import { buildWorkspaceIndex, listReferences, referenceFilePath } from "../references";
import type { Project, Reference } from "../schemas";
import { storeDirFor, type SkillsContext } from "../skills/scope";
import { readSkillMeta } from "../skills/inventory";
import { type Attention, type LostWorker, attentionFor, lostWorkerOf } from "./attention";
import { type BriefReference, buildBrief } from "./brief";
import { backUpWorktree, backupNote } from "./crash-backup";
import { type BoardPrompt, type LavishOptions, feedbackText, findPlanPage, isApproval, openInLavish, parsePollOutput, planTaskDir, pollPlanPage, replyOnPlanPage } from "./planpage";
import path from "node:path";
import { type DeliveryMode, type Effect, type PendingAsk, deriveFromLedger } from "./derive";
import { checkEvent, foldEvents } from "./engine";
import {
  type NewItem,
  appendStageEvents,
  assertItemExists,
  createItem,
  deleteItem,
  findItem,
  itemQueueKey,
  listItems,
  readItemFile,
  readStageEvents,
  readStagesConfig,
  serial,
  writeItemFile,
} from "./items";
import { type ItemState, type StageEvent, type StageEventInput, type StageId, type WorkItem, parseTaskId, taskIdFor } from "./types";

/** What the worker is told once its build is finished and the no-mistakes gate has to run. */
export const NUDGE_GATE_TEXT =
  "Your build is finished. Run /no-mistakes on your branch now and escalate every ask-user finding as needs-decision. Never pass --yes.";

/** What the item's log says when the factory sent the worker a message, and when a worker's question was closed by something other than the factory. */
export const MESSAGE_NOTE = "Sent a message to the worker";

/** How long after listening to a plan page ended it is not started again by itself. Opening the page from the app starts it at once. */
const LISTENER_COOLDOWN_MS = 10 * 60_000;

/** Moves a finished scout's folder out of firstmate's data folder, keeping it, the way a scout that is started over is set aside. */
async function setAside(home: FactoryHome, dir: string, task: string): Promise<void> {
  if (!(await stat(dir).then(() => true, () => false))) return;
  const aside = home.resolve(".local", "replaced-tasks", `${task}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  await mkdir(path.dirname(aside), { recursive: true });
  await rename(dir, aside);
}
export const GATE_ANSWER_NOTE = "Sent an answer to the review gate";
export const OUTSIDE_ANSWER_NOTE = "A worker's question was closed without an answer from the factory. Someone, or the first mate, answered it outside the factory";
/** The notes that say the factory itself answered: a message, or a decision on the review gate. */
const FACTORY_ANSWER = /^(?:Sent a message to the worker|Sent an answer to the review gate|Gate decision sent)/;

/** How much of a worker's terminal is read to see whether it is stopped at a dialog. */
const SCREEN_LINES = 60;
export interface ItemSummary {
  id: string;
  project: string;
  title: string;
  created_at: string;
  current: StageId | null;
  stages: ItemState["stages"];
  pr: string | null;
  stopped: boolean;
  /** 1 for the first pass, higher once changes were asked for after CI/CD. */
  round: number;
  /** What this item needs from a person, if anything. Factory-written labels only. */
  attention: Attention | null;
  /** The program chunk this item was launched for, if any. */
  program: WorkItem["program"] | null;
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
  /** The worker this item's current stage is waiting on, when its terminal is gone. Null while the worker is there. */
  lost: LostWorker | null;
}

export interface AskView {
  kind: PendingAsk["kind"];
  text: string;
  /** Unix seconds when the worker asked. */
  at: number;
}

export interface PipelineEvent {
  type: "item.created" | "item.updated" | "item.deleted";
  data: { id: string; project: string };
}

export interface PipelineDeps {
  home: FactoryHome;
  runner: MissionRunner;
  /** Where the global skill folder is, for reading skill descriptions into briefs. */
  globalSkillsDir: string;
  publish?: (event: PipelineEvent) => void;
  /** Waits between looks at a worker's screen. Tests pass one that does not wait. */
  sleep?: (ms: number) => Promise<void>;
  /** Asks the first mate to tear down what has finished. Left out, or answering "off", when the factory supervises the workers itself. */
  housekeeping?: { tidy(task: string, reason: TidyReason): Promise<TidyOutcome> };
  /** Tears a finished worker down itself, to free its worktree. Used in place of asking the first mate, which may never get to it. */
  cleanup?: { tidy(task: string, reason: TidyReason): Promise<CleanupResult | null> };
  /** How the lavish-axi tool is run, to open a finished plan page. Defaults to the one on the PATH. Tests give a stand-in script. */
  lavish?: LavishOptions;
}

/** Is any stage waiting for a person? */
function waitingForPerson(state: ItemState): boolean {
  return Object.values(state.stages).some((s) => s.status === "needs-human");
}

/** Did the factory send the worker something after the latest time a stage began waiting for a person? */
function answeredByFactory(events: StageEvent[]): boolean {
  let asked = -1;
  events.forEach((e, i) => {
    if (e.type === "stage.status" && e.status === "needs-human") asked = i;
  });
  return events.slice(asked + 1).some((e) => e.type === "note" && FACTORY_ANSWER.test(e.text));
}

function summarize(item: WorkItem, state: ItemState, lost: LostWorker | null): ItemSummary {
  return {
    id: item.id,
    project: item.project,
    title: item.title,
    created_at: item.created_at,
    current: state.current,
    stages: state.stages,
    pr: state.pr,
    stopped: state.stopped,
    round: state.round,
    attention: attentionFor(state, lost),
    program: item.program ?? null,
  };
}

/** What a worker that is still running is told when the person asks for more changes on the same branch and PR. */
export function followUpText(round: number, request: string): string {
  return [
    `The captain read your PR and asks for more changes (round ${round}). Make them on this same branch, so the same PR is updated:`,
    request,
    "",
    "Run /no-mistakes on your branch again when you are done, escalate every ask-user finding as needs-decision, and never pass --yes. Report done with the PR URL once checks are green.",
  ].join("\n");
}

/**
 * Runs work items through the pipeline: dispatches missions when stages start, turns ledger records into stage events,
 * and performs the side effects those transitions call for. Every transition goes through the stage rules in engine.ts.
 */
export class PipelineService {
  private readonly items = new Map<string, WorkItem>();
  /** Items whose plan page the factory is listening to for the person's feedback. */
  private readonly listeners = new Map<string, { stopped: boolean }>();
  /** When listening to an item's page last ended, so a page that is closed is not asked about again at every look. */
  private readonly listenerEnded = new Map<string, number>();
  /** One open ask per item (one worker, one stage). Memory only, rebuilt from the snapshot after a restart. */
  private readonly asks = new Map<string, PendingAsk>();
  /** The ask the user already answered. A snapshot replay of the same ask must not bring it back until the worker moves on. */
  private readonly answered = new Map<string, Pick<PendingAsk, "kind" | "text">>();
  /** The workers whose terminal the last look at the fleet found gone, by item. Memory only: every look rebuilds it, so a worker that came back is never held as gone. */
  private readonly lost = new Map<string, LostWorker>();
  /** How many looks at the fleet were started, and for each item the last one that began before a restart of its worker ended, which says nothing about the new worker. */
  private looks = 0;
  private readonly restarted = new Map<string, number>();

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
    return { item, state, events, plan: await readItemFile(this.home, item, "plan.md"), ask: this.askFor(item.id, state), lost: this.lostFor(item.id, state) };
  }

  /** The held gone worker, only while the item is still at the stage and task it was seen at. Anything else has moved on. */
  private lostFor(id: string, state: ItemState): LostWorker | null {
    const held = this.lost.get(id);
    if (!held || state.stopped || state.current !== held.stage || state.stages[held.stage]?.task !== held.task) return null;
    return held;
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
      const state = foldEvents(config, await readStageEvents(this.home, item));
      out.push(summarize(item, state, this.lostFor(item.id, state)));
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
      await assertItemExists(this.home, item);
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

  /**
   * Throw the plan scout away and start the plan again from the idea. For a scout that was started wrong, such as one briefed without a tool that was
   * missing at the time. Only the Plan stage, while its scout is working or waiting for a person, because a scout reads the code and changes none of it.
   * A new scout has to be startable before the old one is stopped, so a machine that cannot start one never loses the scout it has.
   */
  async restartPlan(id: string): Promise<ItemView> {
    const item = await this.load(id);
    return serial(itemQueueKey(this.home, id), async () => {
      await assertItemExists(this.home, item);
      const state = foldEvents(await readStagesConfig(this.home), await readStageEvents(this.home, item));
      const plan = state.stages.plan;
      if (plan.status !== "running" && plan.status !== "needs-human") {
        throw new FactoryError("pipeline-invalid", `The plan cannot be started over while it is ${plan.status}`);
      }
      await this.assertWorkerCanStart("scout");
      await this.replaceScout(item, "Started the plan over: the old scout was stopped and a new one started");
      this.publish(item);
      return this.view(item);
    });
  }

  /** The item no longer waits on the worker a look at the fleet found gone (it was stopped, or the item went on without it), so that look is over, and one that began before now says nothing about what is next. */
  private workerReplaced(id: string): void {
    this.lost.delete(id);
    this.restarted.set(id, this.looks);
  }

  /** Refuses before anything is stopped when a new worker could not be started, so the one that is there is never lost for nothing. */
  private async assertWorkerCanStart(what: "scout" | "worker"): Promise<void> {
    const blocking = (await this.deps.runner.preflight()).filter((c) => c.required && !c.ok);
    if (blocking.length > 0) {
      throw new FactoryError("missions-unavailable", `A new ${what} cannot start, so the old one was left as it was: ${blocking.map((c) => c.detail).join("; ")}`);
    }
  }

  /** Stops the plan scout, whatever state it is in, and starts a new one from the idea. `note` says why in the item's log. The caller holds the item's lock. */
  private async replaceScout(item: WorkItem, note: string): Promise<void> {
    const task = taskIdFor(item.id, "plan");
    await this.deps.runner.retire(task);
    try {
      await this.dispatch(item, "plan", task);
    } catch (err) {
      // The old scout is gone, so the plan is not running. It says so, and starting the plan again is how to go on.
      this.workerReplaced(item.id);
      await appendStageEvents(this.home, item, [{ type: "note", text: note.slice(0, 500) }, { type: "stage.status", stage: "plan", status: "failed", task, detail: "The old scout was stopped but a new one could not start. Start the plan again" }]);
      this.publish(item);
      throw err;
    }
    await appendStageEvents(this.home, item, [
      { type: "note", text: note.slice(0, 500) },
      { type: "stage.status", stage: "plan", status: "running", task, detail: "Scout is writing the plan" },
    ]);
  }

  /**
   * Start a worker again whose terminal is gone, as after the Mac was restarted: its stage says running, but nothing is working and nothing ever will.
   * The fleet is looked at again first, and a worker that is there is never touched. A scout is started again from the idea.
   * A build worker's changes are saved before anything is stopped (what it committed, what it did not, the files it added and the ones it deleted:
   * see crash-backup.ts), and if they cannot be saved, nothing is stopped. Its checkout is then wiped, and a new worker starts on the same task from the plan
   * and, in a later round, the request and PR it follows. It does not remember the old one: the saved changes are for a person to look at.
   * A gate worker is not restarted: its build is finished and committed, so a new worker would redo it, and the gate runs inside its terminal.
   */
  async restartWorker(id: string): Promise<ItemView> {
    const item = await this.load(id);
    return serial(itemQueueKey(this.home, id), async () => {
      await assertItemExists(this.home, item);
      const state = foldEvents(await readStagesConfig(this.home), await readStageEvents(this.home, item));
      // Looked at now, not taken from the last look: an old look that said the worker was gone must never tear down one that has come back.
      const fleet = await this.deps.runner.snapshot();
      const lost = lostWorkerOf(state, fleet);
      if (!lost) throw new FactoryError("pipeline-invalid", "The worker is not gone, so nothing was restarted. If it is stuck, interrupt it instead");
      if (!lost.restartable) throw new FactoryError("pipeline-invalid", "The gate worker is not restarted by the factory: its build is already finished and committed, and the gate runs inside its terminal. Finish the gate by hand in its checkout");
      await this.assertWorkerCanStart(lost.stage === "plan" ? "scout" : "worker");
      // firstmate hands a checkout to another task once it is free, so a record that is out of date can name one that someone else holds now. Whose work is in it
      // cannot be told, so it is neither saved nor wiped: firstmate's own teardown leaves such a checkout alone too.
      const claimed = lost.worktree !== null && fleet.tasks.some((t) => t.id !== lost.task && t.paths?.worktree?.path === lost.worktree);
      if (lost.stage === "plan") {
        const saved = await this.saveWork(lost.task, lost.worktree, { strict: false, claimed });
        await this.replaceScout(item, saved);
      } else {
        await this.replaceBuilder(item, state, lost, claimed);
      }
      this.workerReplaced(id);
      this.publish(item);
      return this.view(item);
    });
  }

  /**
   * Goes on from the pull request a lost gate already opened, when the gate worker is gone. The gate is run and answered inside that worker's terminal, so it cannot be
   * started again without redoing the build, but a gate that got as far as opening a pull request has done its part, and only the worker's hand-off was lost.
   * The caller has read the gate's own run and GitHub, and says whether the pull request is merged. The factory then writes the records the worker would have written
   * (it opened this pull request, or it was merged), so the stage rules and their effects do the rest, and the item's log says what happened.
   * The fleet is looked at again, the pull request has to be one of this project's, and the run has to be for this worker's branch.
   */
  async continueLostGate(id: string, input: { pr: string; merged: boolean; branch: string | null }): Promise<ItemView> {
    const item = await this.load(id);
    const project = await this.project(item.project);
    const repo = parseGithubRepo(project.remote);
    const theirs = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+$/.exec(input.pr);
    if (!theirs || !repo || theirs[1]?.toLowerCase() !== repo.owner.toLowerCase() || theirs[2]?.toLowerCase() !== repo.name.toLowerCase()) {
      throw new FactoryError("pipeline-invalid", "That pull request is not in this project's repository, so nothing was continued");
    }
    const state = foldEvents(await readStagesConfig(this.home), await readStageEvents(this.home, item));
    const fleet = await this.deps.runner.snapshot();
    const lost = lostWorkerOf(state, fleet);
    if (lost?.stage !== "gate") throw new FactoryError("pipeline-invalid", "The gate worker is not gone, so there is nothing to continue from");
    const row = fleet.tasks.find((t) => t.id === lost.task);
    if (input.branch && row?.branch && row.branch !== input.branch) {
      throw new FactoryError("pipeline-invalid", "The gate run is for another branch than this worker's, so nothing was continued");
    }
    const ts = Math.floor(Date.now() / 1000);
    const { task } = lost;
    const records: LedgerRecord[] = input.merged
      ? [
          { v: 1, ts, event: "task.pr_ready", task, pr: input.pr },
          { v: 1, ts, event: "task.merged", task, via: "pr", pr: input.pr },
        ]
      : [{ v: 1, ts, event: "task.status", task, state: "done", key: null, text: ` PR ${input.pr}` }];
    await this.handleRecords(records);
    this.workerReplaced(id);
    await this.note(
      id,
      input.merged
        ? `Continued from the pull request ${input.pr}, which is merged on GitHub: the gate worker was gone, but the gate had finished and opened it`
        : `Continued from the pull request ${input.pr}: the gate worker was gone, but the gate had finished and opened it, and GitHub shows no failing checks on it. Its checks and the merge are followed from here`,
    );
    return this.get(id);
  }

  /**
   * Saves a gone worker's checkout, and says in words the factory wrote what was kept and where. A build worker's work is all there is of it, so when it cannot be
   * saved this throws and the caller stops there. A scout writes a report and changes no code, so it is started again even then, and the note says so.
   */
  private async saveWork(task: string, worktree: string | null, how: { strict: boolean; claimed: boolean }): Promise<string> {
    const why = `Restarted the worker (${task}) because its terminal was gone.`;
    if (how.claimed) {
      if (how.strict) throw new FactoryError("pipeline-invalid", "Another task's record names the same checkout as this worker's, so the factory cannot tell whose changes are in it. Nothing was stopped");
      return `${why} Its checkout is also named by another task's record, so it was not touched`;
    }
    if (!worktree) return `${why} Its checkout is no longer on this machine, so there was nothing to save`;
    try {
      return backupNote(task, await backUpWorktree({ home: this.home, task, worktree }));
    } catch (err) {
      if (!how.strict) return `${why} Its checkout could not be saved first, which does no harm: a scout changes no code`;
      const detail = err instanceof FactoryError ? err.message : "an unexpected error";
      throw new FactoryError("mission-failed", `${detail}. Nothing was stopped, so the worker's changes are where they were`);
    }
  }

  /** What a build worker started again for a later round is told, as `continueItem` tells one that starts after a merge. A round after the first needs the request that was saved with it. */
  private async followUpFor(item: WorkItem, state: ItemState, task: string): Promise<{ request: string; pr: string | null; merged: boolean } | undefined> {
    if (state.round < 2) return undefined;
    const request = (await readItemFile(this.home, item, `requests/${state.round}.md`))?.trim();
    if (!request) {
      throw new FactoryError("pipeline-invalid", `The request for round ${state.round} was not found next to the item, so a new worker could not be told what to change. The worker was left as it was`);
    }
    // A round that started after the merge has a worker of its own. One that was told on the old worker's branch has the old worker's task, and its PR is still open.
    return { request, pr: state.pr, merged: task === taskIdFor(item.id, "build", state.round) };
  }

  private async replaceBuilder(item: WorkItem, state: ItemState, lost: LostWorker, claimed: boolean): Promise<void> {
    const { task } = lost;
    // Everything that can refuse comes before anything is stopped.
    const followUp = await this.followUpFor(item, state, task);
    const saved = await this.saveWork(task, lost.worktree, { strict: true, claimed });
    await this.deps.runner.retire(task);
    try {
      await this.dispatch(item, "build", task, undefined, followUp);
    } catch (err) {
      // The old worker is gone and its changes are saved, so the build is not running. It says so, and it is shown as gone again once firstmate has stopped listing it.
      this.workerReplaced(item.id);
      await appendStageEvents(this.home, item, [
        { type: "note", text: saved.slice(0, 500) },
        { type: "stage.status", stage: "build", status: "failed", task, detail: "The old worker was stopped and its changes saved, but a new one could not start. Restart the worker to try again" },
      ]);
      this.publish(item);
      throw err;
    }
    await appendStageEvents(this.home, item, [
      { type: "note", text: saved.slice(0, 500) },
      // The person approved this build before, and a stage that failed forgets that. Starting the worker again is their own click, so the stage rules are not asked again.
      { type: "stage.status", stage: "build", status: "running", task, detail: state.round > 1 ? "Worker is making the changes you asked for" : "Worker is building", external: true },
    ]);
  }

  /**
   * Delete an item and stop whatever is working for it. A worker that cannot be stopped keeps the item, so nothing is left running with no item behind it.
   * Only the tasks the fleet lists are stopped, so an item that never started asks the first mate for nothing.
   * The item's folder is set aside, not removed. A PR the worker opened on GitHub is left as it is.
   */
  async remove(id: string): Promise<void> {
    const item = await this.load(id);
    await serial(itemQueueKey(this.home, id), async () => {
      const state = foldEvents(await readStagesConfig(this.home), await readStageEvents(this.home, item));
      const named = new Set<string>([taskIdFor(id, "plan")]);
      for (let round = 1; round <= state.round; round++) named.add(taskIdFor(id, "build", round));
      for (const s of Object.values(state.stages)) if (s.task) named.add(s.task);
      const running = new Set((await this.deps.runner.snapshot()).tasks.map((row) => row.id));
      for (const task of named) if (running.has(task)) await this.deps.runner.retire(task);
      await deleteItem(this.home, item);
      this.items.delete(id);
      this.lost.delete(id);
      this.restarted.delete(id);
      this.stopListening(id);
    });
    this.publish(item, "item.deleted");
  }

  /** Approve the stage that is waiting for a human. Approving Build starts the worker, and approving Merge merges the PR. */
  async approve(id: string, stage: StageId): Promise<ItemView> {
    const item = await this.load(id);
    return serial(itemQueueKey(this.home, id), async () => {
      if (stage === "build") {
        // A plan being revised still shows the build as waiting, so the plan has to be finished before anything can start on it.
        const now = foldEvents(await readStagesConfig(this.home), await readStageEvents(this.home, item));
        if (now.stages.plan.status !== "done") throw new FactoryError("pipeline-invalid", "The plan is being revised. Approve it when the new plan is ready");
      }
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
   * `note` is what the item's log says the factory did.
   */
  async steer(id: string, text: string, opts: { answersGate?: boolean; answersAsk?: boolean; note?: string } = {}): Promise<void> {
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
    const item = await this.load(id);
    // The note is written under the same lock the ledger handler takes, so the worker's "resolved" line cannot be read before the note that says the factory sent the answer.
    await serial(itemQueueKey(this.home, id), async () => {
      await this.deps.runner.steer(task, text, { resolveKey });
      await appendStageEvents(this.home, item, [{ type: "note", text: (opts.note ?? (opts.answersGate ? GATE_ANSWER_NOTE : MESSAGE_NOTE)).slice(0, 500) }]);
    });
    if (opts.answersAsk) {
      const held = this.asks.get(id);
      if (held) this.answered.set(id, { kind: held.kind, text: held.text });
      this.asks.delete(id);
    }
    this.publish(item);
  }

  /**
   * Ask for more changes once the PR is ready to merge or merged, and run Build, Gate, PR & CI and Merge again as the next round.
   * Before the merge the worker is still there, so it is told on its own branch and the same PR is updated. After the merge it is gone, so a new
   * worker starts from the updated default branch with the plan, the merged PR and this request. Nothing is recorded when the worker cannot be reached.
   */
  async continueItem(id: string, text: string): Promise<ItemView> {
    const request = text.trim();
    if (request === "") throw new FactoryError("pipeline-invalid", "Say what should change");
    const item = await this.load(id);
    return serial(itemQueueKey(this.home, id), async () => {
      await assertItemExists(this.home, item);
      const config = await readStagesConfig(this.home);
      const state = foldEvents(config, await readStageEvents(this.home, item));
      const round = state.round + 1;
      const merged = state.stages.merge.status === "done";
      const task = merged ? taskIdFor(item.id, "build", round) : (state.stages.build.task ?? taskIdFor(item.id, "build", state.round));
      const problem = checkEvent(config, state, { type: "round.started", round, task });
      if (problem) throw new FactoryError("pipeline-invalid", problem);
      if (merged) {
        const blocking = (await this.deps.runner.preflight()).filter((c) => c.required && !c.ok);
        if (blocking.length > 0) throw new FactoryError("missions-unavailable", `A new worker cannot start: ${blocking.map((c) => c.detail).join("; ")}`);
      }
      await writeItemFile(this.home, item, `requests/${round}.md`, `${request}\n`);
      if (merged) await this.dispatch(item, "build", task, undefined, { request, pr: state.pr });
      else await this.deps.runner.steer(task, followUpText(round, request));
      await appendStageEvents(
        this.home,
        item,
        [
          { type: "round.started", round, task },
          { type: "note", text: merged ? `Asked for changes (round ${round}): a new worker started from the updated default branch` : `Asked for changes (round ${round}): sent to the worker, same branch and PR` },
        ],
        { strict: true },
      );
      this.publish(item);
      return this.view(item);
    });
  }

  async peek(id: string, lines?: number): Promise<string> {
    return this.deps.runner.peek((await this.activeTask(id)).task, lines);
  }

  /** The Lavish page the current worker has open for the person to review, if it has one. A local address, found from the tools' own records. */
  async board(id: string): Promise<{ board: Board | null }> {
    return { board: await this.deps.runner.board((await this.activeTask(id)).task) };
  }

  /** Whether the plan scout wrote an HTML page for the person to review, and its file name. It outlasts the scout. Reads only. */
  async planPage(id: string): Promise<{ exists: boolean; file: string | null }> {
    const item = await this.load(id);
    const file = await findPlanPage(this.home, item.id);
    return { exists: file !== null, file: file ? path.basename(file) : null };
  }

  /** Starts or resumes the Lavish session for the plan page and returns its local address. A session the person ended is not reopened. */
  async openPlanPage(id: string): Promise<{ url: string }> {
    const item = await this.load(id);
    const file = await findPlanPage(this.home, item.id);
    if (!file) throw new FactoryError("pipeline-invalid", "The plan scout wrote no page for this item");
    const url = await openInLavish(file, this.deps.lavish);
    this.listenerEnded.delete(item.id); // the person asked for the page, so it is listened to even if it was closed a moment ago
    this.listenToPlanPage(item, file);
    return { url };
  }

  /**
   * Starts listening to the person's feedback on the plan page, unless it already is. The page's chat and approve buttons only reach an agent that is
   * polling it, and the scout is gone once its plan is written, so the factory is that agent. Nothing is started for a page that was closed recently.
   * ponytail: one poll at a time per item, in memory. A restart of the server drops it, and the next look at the item (reconcile) starts it again.
   */
  private listenToPlanPage(item: WorkItem, file: string): void {
    if (this.listeners.has(item.id)) return;
    if (Date.now() - (this.listenerEnded.get(item.id) ?? 0) < LISTENER_COOLDOWN_MS) return;
    const listener = { stopped: false };
    this.listeners.set(item.id, listener);
    void this.listen(item, file, listener).finally(() => {
      if (this.listeners.get(item.id) === listener) this.listeners.delete(item.id);
      this.listenerEnded.set(item.id, Date.now());
    });
  }

  private stopListening(id: string): void {
    const l = this.listeners.get(id);
    if (l) l.stopped = true;
    this.listeners.delete(id);
  }

  private async listen(item: WorkItem, file: string, listener: { stopped: boolean }): Promise<void> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let reply: string | undefined;
    let failures = 0;
    while (!listener.stopped) {
      const res = await pollPlanPage(file, this.deps.lavish, reply);
      reply = undefined;
      if (listener.stopped) return;
      const polled = parsePollOutput(res.stdout);
      if (polled.kind === "stopped") {
        // A wait that ran out of time is simply asked again. Anything else that is not feedback is a page that is gone, or a tool that is not working.
        if (res.code === 124) continue;
        if (res.code === 0 || ++failures >= 3) return;
        await sleep(5_000);
        continue;
      }
      failures = 0;
      const outcome = polled.prompts.length > 0 ? await this.handleBoardFeedback(item, file, polled.prompts, polled.ended) : null;
      if (outcome?.done || polled.ended) return;
      reply = outcome?.reply;
    }
  }

  /** What the person sent from the plan page: "approved" approves the plan, and anything else is sent back to a scout as feedback. */
  private async handleBoardFeedback(item: WorkItem, file: string, prompts: BoardPrompt[], ended: boolean): Promise<{ reply: string; done: boolean }> {
    try {
      const state = foldEvents(await readStagesConfig(this.home), await readStageEvents(this.home, item));
      const waiting = state.stages.plan.status === "done" && state.stages.build.status === "awaiting-approval" && !state.stages.build.approved;
      if (isApproval(prompts)) {
        if (!waiting) {
          await this.note(item.id, "An approval came from the plan page while the plan was not waiting for one, so it was ignored");
          return { reply: "The plan is not waiting for approval right now.", done: false };
        }
        await this.note(item.id, "Approved the plan from the Lavish page");
        await this.approve(item.id, "build");
        if (!ended) await replyOnPlanPage(file, "Plan approved. The build is starting.", this.deps.lavish);
        return { reply: "Plan approved. The build is starting.", done: true };
      }
      const text = feedbackText(prompts);
      if (waiting) {
        await this.revisePlan(item.id, text);
        return { reply: "Got it. A scout is revising the plan. Open the plan page again when it is ready.", done: false };
      }
      if (state.stages.plan.status === "running" || state.stages.plan.status === "needs-human") {
        await this.steer(item.id, `The captain sent this from the plan page:\n${text}`, { note: "Sent the captain's comments from the plan page to the scout" });
        return { reply: "Got it. The scout has your comments.", done: false };
      }
      await this.note(item.id, "Comments came from the plan page while there was no plan to revise, so they were ignored");
      return { reply: "There is no plan to revise right now.", done: false };
    } catch (err) {
      const why = err instanceof FactoryError ? err.message : "an unexpected error";
      await this.note(item.id, `Could not act on what came from the plan page: ${why}`.slice(0, 500)).catch(() => {});
      return { reply: "That could not be acted on. Use the factory's own Approve button.", done: false };
    }
  }

  /**
   * Revise a plan the person has read, from their comments. Only while the plan is finished and waiting for approval: the old scout is gone by then,
   * so a new one starts with the comments and the earlier plan, and the plan stage is running again until it writes the new plan.
   * The old scout's folder is set aside, not deleted, because firstmate will not write a brief over it.
   */
  async revisePlan(id: string, feedback: string): Promise<ItemView> {
    const item = await this.load(id);
    return serial(itemQueueKey(this.home, id), async () => {
      await assertItemExists(this.home, item);
      const state = foldEvents(await readStagesConfig(this.home), await readStageEvents(this.home, item));
      if (state.stages.plan.status !== "done" || state.stages.build.status !== "awaiting-approval" || state.stages.build.approved) {
        throw new FactoryError("pipeline-invalid", "The plan can only be revised while it waits for approval");
      }
      const blocking = (await this.deps.runner.preflight()).filter((c) => c.required && !c.ok);
      if (blocking.length > 0) {
        throw new FactoryError("missions-unavailable", `A new scout cannot start: ${blocking.map((c) => c.detail).join("; ")}`);
      }
      const task = taskIdFor(item.id, "plan");
      const earlier = await readItemFile(this.home, item, "plan.md");
      const running = new Set((await this.deps.runner.snapshot()).tasks.map((row) => row.id));
      if (running.has(task)) await this.deps.runner.retire(task);
      else await setAside(this.home, planTaskDir(this.home, item.id), task);
      await this.dispatch(item, "plan", task, { feedback, plan: earlier });
      await appendStageEvents(this.home, item, [
        { type: "note", text: "Revising the plan from the captain's comments: a new scout started" },
        // The plan was finished, which the stage rules do not let go back to running, so this is told as an event from outside them. The build stays waiting behind it.
        { type: "stage.status", stage: "plan", status: "running", task, detail: "Scout is revising the plan", external: true },
      ]);
      this.publish(item);
      return this.view(item);
    });
  }

  /** Starts listening again for every plan that waits for approval, so a server that was restarted does not leave an open page with nobody on it. */
  private async resumeListeners(): Promise<void> {
    for (const summary of await this.list()) {
      if (this.listeners.has(summary.id) || summary.stages.plan.status !== "done" || summary.stages.build.status !== "awaiting-approval") continue;
      const item = await this.load(summary.id).catch(() => null);
      const file = item ? await findPlanPage(this.home, item.id) : null;
      if (item && file) this.listenToPlanPage(item, file);
    }
  }

  /**
   * The worker's own report, as it wrote it: what it found, and what it asks of the person when it has stopped for a decision.
   * It is the worker's words and is never kept in the item's facts, so it is read when someone asks. Null when it has written none.
   */
  async report(id: string): Promise<string | null> {
    return this.deps.runner.readReport((await this.activeTask(id)).task);
  }

  /**
   * What a worker's terminal is stopped at, when it is one of Claude Code's selection dialogs (a folder to trust, a command to allow).
   * A worker cannot be unstuck from here by firstmate, whose own steering has no arrow keys, and the person has no terminal open.
   * It is the worker's own screen: read when someone looks, shown as text, and never kept in the item's facts.
   */
  async screen(id: string): Promise<{ dialog: ScreenDialog | null }> {
    const { task } = await this.activeTask(id);
    return { dialog: await this.readDialog(task) };
  }

  /**
   * Chooses the option of the dialog that the person clicked. The highlight is moved there one key at a time, with a look at the screen after
   * each, and Enter is pressed only once the highlight is on that option. Dialogs open with the cursor on the safe choice, such as "No, exit",
   * so a press of Enter alone would be the wrong answer. If the screen is no longer the one that was shown, or does not move as expected,
   * nothing is chosen.
   */
  async answerScreen(id: string, dialogId: string, option: string): Promise<void> {
    const { task } = await this.activeTask(id);
    const item = await this.load(id);
    await serial(itemQueueKey(this.home, id), async () => {
      await chooseDialogOption({
        read: () => this.readDialog(task),
        press: (key) => this.deps.runner.pressKey(task, key),
        dialogId,
        option,
        sleep: this.deps.sleep,
      });
      await appendStageEvents(this.home, item, [{ type: "note", text: "Answered a question the worker had stopped at in its terminal" }]);
    });
    this.publish(item);
  }

  private async readDialog(task: string): Promise<ScreenDialog | null> {
    try {
      return parseScreenDialog(await this.deps.runner.peek(task, SCREEN_LINES));
    } catch (err) {
      // A window that is gone has no dialog.
      if (err instanceof FactoryError && err.code === "mission-failed") return null;
      throw err;
    }
  }

  async control(id: string, action: "interrupt" | "exit" | "relaunch"): Promise<void> {
    await this.deps.runner.control((await this.activeTask(id)).task, action);
  }

  /** The firstmate task currently doing the item's work. */
  private async activeTask(id: string): Promise<{ task: string; state: ItemState }> {
    const item = await this.load(id);
    const state = foldEvents(await readStagesConfig(this.home), await readStageEvents(this.home, item));
    const stage = state.current;
    if (!stage) throw new FactoryError("pipeline-invalid", "The pipeline is finished and no worker is running. Ask for changes to start another round");
    const role = stage === "plan" ? "plan" : "build";
    const task = (stage && state.stages[stage].task) || taskIdFor(item.id, role);
    if (state.stages[stage].status === "pending" || state.stages[stage].status === "awaiting-approval") {
      throw new FactoryError("pipeline-invalid", "No worker is running for this item yet");
    }
    return { task, state };
  }

  // ---- dispatch and effects -------------------------------------------------------------------------------------

  private async dispatch(
    item: WorkItem,
    role: "plan" | "build",
    task: string,
    revision?: { feedback: string; plan: string | null },
    followUp?: { request: string; pr: string | null; merged?: boolean },
  ): Promise<void> {
    const project = await this.project(item.project);
    const references = await this.referencesFor(item);
    const skills = await this.skillsFor(item, project);
    const plan = role === "build" ? await readItemFile(this.home, item, "plan.md") : null;
    const { taskText, specText } = buildBrief({ item, role, references, skills, plan, revision, followUp });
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
    // Tidying up is not a stage, so a failure to ask for it never holds an item up. It is told in the item's log, and the next look asks again.
    if (effect.type === "tidy") return this.tidy(item, effect.task, effect.reason);
    try {
      if (effect.type === "save-plan") {
        const report = await this.deps.runner.readReport(effect.task);
        if (report) {
          await assertItemExists(this.home, item);
          await writeItemFile(this.home, item, "plan.md", report);
          // Only once the plan is safe in the item, because the scout's checkout goes with it.
          await this.tidy(item, effect.task, "plan-saved");
          // The scout is going away, and the page it opened is only answered by whoever listens to it from now on.
          const page = await findPlanPage(this.home, item.id);
          if (page) {
            this.listenerEnded.delete(item.id);
            this.listenToPlanPage(item, page);
          }
        }
      } else if (effect.type === "nudge-gate") {
        await this.deps.runner.steer(effect.task, NUDGE_GATE_TEXT);
      } else {
        await this.deps.runner.prCheck(effect.task, effect.pr);
      }
    } catch {
      const failure: Record<Exclude<Effect["type"], "tidy">, { stage: StageId; detail: string }> = {
        "save-plan": { stage: "plan", detail: "The plan was written but could not be read" },
        "nudge-gate": { stage: "gate", detail: "Could not ask the worker to start the gate. Send it a message from here" },
        "pr-check": { stage: "pr_ci", detail: "Could not register the PR with firstmate. Check it on GitHub" },
      };
      const f = failure[effect.type];
      await appendStageEvents(this.home, item, [{ type: "stage.status", stage: f.stage, status: "needs-human", task: effect.task, detail: f.detail }]);
    }
  }

  /** Asks the first mate to tear down a finished worker, when one supervises, and says so in the item's log. */
  private async tidy(item: WorkItem, task: string, reason: TidyReason): Promise<void> {
    const what = reason === "plan-saved" ? "finished scout" : "merged worker";
    if (this.deps.cleanup) return this.cleanUp(item, task, what, reason);
    if (!this.deps.housekeeping) return;
    try {
      if ((await this.deps.housekeeping.tidy(task, reason)) === "asked") {
        await appendStageEvents(this.home, item, [{ type: "note", text: `Asked the first mate to tear down the ${what}` }]);
      }
    } catch {
      await appendStageEvents(this.home, item, [{ type: "note", text: `Could not ask the first mate to tear down the ${what}. It stays until it is torn down` }]);
    }
  }

  /** Workers being torn down right now, so a look at the item while one is under way does not start it twice. */
  private readonly cleaning = new Set<string>();

  /**
   * Tears the worker down in the background and says how it went in the item's log. A teardown takes seconds and must not hold up the ledger,
   * and one that firstmate refuses, such as a worktree with work that has not landed, is said once and left for a person to decide.
   */
  private cleanUp(item: WorkItem, task: string, what: string, reason: TidyReason): void {
    if (this.cleaning.has(task)) return;
    this.cleaning.add(task);
    void (async () => {
      try {
        const result = await this.deps.cleanup?.tidy(task, reason);
        if (!result) return;
        const text =
          result.outcome === "done"
            ? `Tore down the ${what}, which frees its worktree`
            : result.repeated
              ? null
              : `Could not tear down the ${what} yet, so it keeps its worktree: ${result.why}`.slice(0, 500);
        if (text) {
          await appendStageEvents(this.home, item, [{ type: "note", text }]);
          this.publish(item);
        }
      } catch {
        // The item was deleted meanwhile, or its log cannot be written. The next look at it tries again.
      } finally {
        this.cleaning.delete(task);
      }
    })();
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

      try {
        const effects = await serial(itemQueueKey(this.home, item.id), async () => {
          const config = await readStagesConfig(this.home);
          const events = await readStageEvents(this.home, item);
          const state = foldEvents(config, events);
          // A later round has its own worker, or the same one told to go on. Records of an earlier worker say nothing about it, and the snapshot's reading of
          // a worker that was reused still says "done" from the round before, which must not finish the new round.
          if (ref.role === "build" && state.round > 1 && (rec.task !== state.stages.build.task || (rec.replay === true && ref.round < state.round))) return [];
          const derived = deriveFromLedger({ config, mode: mode as DeliveryMode }, state, ref.role, rec);
          if (derived.ask?.action === "set") {
            // A snapshot replay has no key and a new timestamp. When it says what is already held, keep the original key and time.
            const held = this.asks.get(item.id);
            const same = held && held.kind === derived.ask.ask.kind && held.text === derived.ask.ask.text;
            const done = this.answered.get(item.id);
            const replayOfAnswered = done && done.kind === derived.ask.ask.kind && done.text === derived.ask.ask.text;
            if (!replayOfAnswered) this.asks.set(item.id, same ? held : derived.ask.ask);
          } else if (derived.ask?.action === "clear") {
            this.asks.delete(item.id);
            this.answered.delete(item.id);
          }
          const toWrite: StageEventInput[] = [...derived.events];
          // The first mate is told not to answer a worker, and the factory sends every answer itself. A question that was closed with no answer of
          // the factory's after it was asked was closed some other way, and the item's log says so, so it is not a silent change.
          if (rec.event === "task.status" && rec.state === "resolved" && derived.events.length > 0 && waitingForPerson(state) && !answeredByFactory(events)) {
            toWrite.push({ type: "note", text: OUTSIDE_ANSWER_NOTE });
          }
          const { written } = await appendStageEvents(this.home, item, toWrite);
          return written.length > 0 ? derived.effects : [];
        });
        if (effects.length > 0) touched.set(item.id, item);
        for (const effect of effects) await this.runEffect(item, effect);
        touched.set(item.id, item);
      } catch (err) {
        if (err instanceof FactoryError && err.code === "item-not-found") continue;
        throw err;
      }
    }
    for (const item of touched.values()) this.publish(item);
  }

  /** Heal anything the ledger dropped by replaying what the snapshot says through the same logic. */
  async reconcile(): Promise<{ tasks: number }> {
    const look = ++this.looks;
    const snapshot = await this.deps.runner.snapshot();
    const records = snapshot.tasks.flatMap((row) => (parseTaskId(row.id) ? recordsFromSnapshotRow(row) : []));
    await this.handleRecords(records);
    await this.refreshLost(snapshot, look);
    await this.tidyFinished(snapshot.tasks.map((row) => row.id));
    await this.resumeListeners();
    return { tasks: snapshot.tasks.length };
  }

  /**
   * Finds the items whose worker is gone, from what the fleet says now, and tells the screen about each one that changed.
   * It runs after the records were folded, so a stage is judged by where the records left it. A look that began before a worker of that item was restarted
   * says nothing about the new one, so it is not believed for that item.
   */
  private async refreshLost(snapshot: FleetSnapshot, look: number): Promise<void> {
    const config = await readStagesConfig(this.home);
    const next = new Map<string, LostWorker>();
    const changed: WorkItem[] = [];
    for (const item of await listItems(this.home)) {
      this.items.set(item.id, item);
      const found = (this.restarted.get(item.id) ?? -1) >= look ? null : lostWorkerOf(foldEvents(config, await readStageEvents(this.home, item)), snapshot);
      if (found) next.set(item.id, found);
      if (JSON.stringify(found) !== JSON.stringify(this.lost.get(item.id) ?? null)) changed.push(item);
    }
    this.lost.clear();
    for (const [id, found] of next) this.lost.set(id, found);
    for (const item of changed) this.publish(item);
  }

  /**
   * Asks again for the finished workers that are still there. A note that was never sent, because the server stopped first or the first mate was
   * off at the time, and work that finished before a first mate was turned on, are caught here. A note that was sent is not sent twice.
   */
  private async tidyFinished(tasks: string[]): Promise<void> {
    if (!this.deps.housekeeping && !this.deps.cleanup) return;
    for (const task of tasks) {
      const ref = parseTaskId(task);
      if (!ref) continue;
      let item: WorkItem;
      try {
        item = await this.load(ref.itemId);
      } catch (err) {
        if (err instanceof FactoryError && err.code === "item-not-found") continue;
        throw err;
      }
      const state = foldEvents(await readStagesConfig(this.home), await readStageEvents(this.home, item));
      if (ref.role === "plan") {
        // The scout's checkout goes with it, so only once the plan is safe in the item.
        if (state.stages.plan.status === "done" && (await readItemFile(this.home, item, "plan.md")) !== null) await this.tidy(item, task, "plan-saved");
      } else if (state.stages.merge.status === "done") {
        await this.tidy(item, task, "merged");
      }
    }
  }
}
