import path from "node:path";
import { z } from "zod";
import { FactoryError } from "../errors";
import type { PullRequestInfo } from "../activity/github";
import type { FactoryHome } from "../home";
import type { MissionRunner } from "../missions/types";
import { type ItemState, type WorkItem, taskIdFor } from "../pipeline/types";
import { listItems, readItemFile, writeItemFile } from "../pipeline/items";
import type { ItemView, PipelineService } from "../pipeline/service";
import type { NoMistakesClient } from "./client";
import { FINDING_ID, type GateLog, type GateRound, type GateRun, RUN_ID } from "./types";

/** The decision key firstmate carries for a gate that waits for a human: `nm-<run>-<step>`. */
const GATE_KEY = /^nm-([0-9A-Z]{26})-([a-z][a-z0-9_-]{0,40})$/;

/** The ending a worker adds to a decision key when it asks again. */
const CLARIFY_SUFFIX = "-clarify";

export function parseGateKey(key: string | null | undefined): { run: string; step: string } | null {
  const m = key ? GATE_KEY.exec(key) : null;
  return m ? { run: m[1] as string, step: m[2] as string } : null;
}

export interface GateView {
  /** False when the factory cannot read the gate: the tool is missing, its daemon is down, or no run is known yet. */
  available: boolean;
  /** Why it is not available, in words for a person. */
  reason: string | null;
  run: GateRun | null;
  /** The rounds of the step the gate is parked at, or of the latest step that had findings. */
  rounds: GateRound[];
  /** Which step `rounds` belong to. */
  rounds_step: string | null;
  log: GateLog | null;
  /** The decision the gate is waiting for, if this item's worker holds one the factory can send. */
  decision: GateDecisionState | null;
}

export interface GateDecisionState {
  key: string;
  step: string;
  /** The worker asked again because the last answer did not tell it exactly what to run. Choosing here sends the exact command. */
  clarify: boolean;
  can: { approve: boolean; fix: boolean; complete_coverage: boolean };
  /** Approving now would accept a review that did not look at every file. */
  coverage_incomplete: boolean;
  unverified_files: number | null;
  /** Finding ids that cannot be put in a command (anything but a plain slug), so they can only be decided in the terminal. */
  unsendable: string[];
}

/** What a person can decide at a gate from the factory. `skip` is deliberately missing: on a review gate with findings it fails the run. */
export const DecisionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), accept_unreviewed: z.boolean().optional() }),
  z.object({ action: z.literal("fix"), findings: z.array(z.string()).min(1), ignore: z.array(z.string()).default([]) }),
  z.object({ action: z.literal("complete-coverage") }),
]);
export type GateDecision = z.infer<typeof DecisionSchema>;

/** Reads one pull request on GitHub. The factory's GitHub client is one. */
export interface PullRequestReader {
  pullRequest(url: string): Promise<PullRequestInfo>;
}

/** Whether a gate whose worker is gone can be gone on from the pull request it opened, and if not, why. */
export interface GateContinuation {
  /** True when the gate finished its steps up to the pull request, and the pull request is merged or open with no failing checks. */
  available: boolean;
  /** Why it is not, in words for a person. */
  reason: string | null;
  pr: string | null;
  /** What GitHub says about the pull request, when it could be read. */
  state: "merged" | "open" | null;
  branch: string | null;
}

const GateRefSchema = z.object({ run: z.string().regex(RUN_ID), branch: z.string().optional() });

/** A run that has ended and will not change again. A run waiting on CI still says running. */
const ENDED_RUN = new Set(["completed", "failed", "cancelled", "handed_off"]);

/** How long to wait before looking again for a newer run of an item whose stored run has ended. */
const REDISCOVER_MS = 15_000;

export interface GateServiceDeps {
  home: FactoryHome;
  client: NoMistakesClient;
  pipeline: PipelineService;
  runner: MissionRunner;
  /** How long a view is reused. A page that polls and an event stream that refreshes should not each run the tool. */
  cacheMs?: number;
  /** Reads pull requests, to go on from one a lost gate opened. Without it nothing can be continued. */
  github?: PullRequestReader;
}

/**
 * The gate as the pipeline's items see it. It reads runs through NoMistakesClient (inspection only) and sends a person's decision to
 * the worker that owns the run, as docs/adapter-contracts.md section 6 recommends: answering a run directly would race the worker.
 */
export class GateService {
  private readonly cache = new Map<string, { at: number; view: GateView }>();
  private readonly cacheMs: number;
  /** When each item last looked for a newer run, so a page that polls does not run the snapshot script every few seconds. */
  private readonly rediscovered = new Map<string, number>();

  constructor(private readonly deps: GateServiceDeps) {
    this.cacheMs = deps.cacheMs ?? 2000;
  }

  // ---- finding the run ------------------------------------------------------------------------------------------------

  private async storedRun(item: WorkItem): Promise<string | null> {
    const text = await readItemFile(this.deps.home, item, "gate.json");
    if (!text) return null;
    try {
      const ref = GateRefSchema.safeParse(JSON.parse(text));
      return ref.success ? ref.data.run : null;
    } catch {
      return null;
    }
  }

  /** The run id is kept with the item, because the decision key goes away once the gate is answered and the worker's checkout goes away at teardown. */
  private async remember(item: WorkItem, run: string, branch?: string): Promise<void> {
    if ((await this.storedRun(item)) === run) return;
    await writeItemFile(this.deps.home, item, "gate.json", `${JSON.stringify({ run, branch })}\n`);
  }

  /** Ask no-mistakes from inside the worker's checkout, which finds the newest run of that branch. */
  private async discover(item: WorkItem, state: ItemState): Promise<string | null> {
    const task = state.stages.build.task ?? taskIdFor(item.id, "build");
    const snapshot = await this.deps.runner.snapshot();
    const wt = snapshot.tasks.find((t) => t.id === task)?.paths?.worktree;
    if (!wt?.path || wt.present === false || !path.isAbsolute(wt.path)) return null;
    const run = await this.deps.client.status({ cwd: wt.path });
    if (!run) return null;
    await this.remember(item, run.id, run.branch);
    return run.id;
  }

  private async locate(item: WorkItem, state: ItemState): Promise<string | null> {
    const key = parseGateKey(state.stages.gate.gate_key);
    if (key) {
      await this.remember(item, key.run);
      return key.run;
    }
    const stored = await this.storedRun(item);
    if (stored) return stored;
    const gate = state.stages.gate.status;
    return gate === "running" || gate === "needs-human" ? this.discover(item, state) : null;
  }

  /**
   * The stored run can be an old one: when a run has ended and the gate is going again, a push started a newer run on the same branch.
   * Its decision key only appears once it parks, so until then the worker's checkout is the one place that knows which run is newest.
   */
  private async newerRun(item: WorkItem, state: ItemState, run: GateRun): Promise<GateRun | null> {
    const gate = state.stages.gate.status;
    if (!ENDED_RUN.has(run.status) || (gate !== "running" && gate !== "needs-human")) return null;
    const last = this.rediscovered.get(item.id);
    if (last !== undefined && Date.now() - last < REDISCOVER_MS) return null;
    this.rediscovered.set(item.id, Date.now());
    const id = await this.discover(item, state);
    return id && id !== run.id ? this.deps.client.status({ run: id }) : null;
  }

  /** Remember the run of every item whose gate is going, and move to a newer one when the remembered run has ended. Called on the supervisor's reconcile. */
  async discoverAll(): Promise<void> {
    for (const item of await listItems(this.deps.home)) {
      const { state } = await this.deps.pipeline.get(item.id);
      const gate = state.stages.gate.status;
      if (gate !== "running" && gate !== "needs-human") continue;
      try {
        const runId = await this.locate(item, state);
        const run = runId ? await this.deps.client.status({ run: runId }) : null;
        if (run) await this.newerRun(item, state, run);
      } catch (err) {
        if (!(err instanceof FactoryError)) throw err; // the daemon being down is not worth more than a skipped item
      }
    }
  }

  // ---- reading -----------------------------------------------------------------------------------------------------------

  async view(id: string, opts: { fresh?: boolean } = {}): Promise<GateView> {
    const hit = this.cache.get(id);
    if (!opts.fresh && hit && Date.now() - hit.at < this.cacheMs) return hit.view;
    const view = await this.build(id);
    this.cache.set(id, { at: Date.now(), view });
    return view;
  }

  private async build(id: string): Promise<GateView> {
    const { item, state } = await this.deps.pipeline.get(id);
    const none = (reason: string): GateView => ({ available: false, reason, run: null, rounds: [], rounds_step: null, log: null, decision: null });

    let runId: string | null;
    let run: GateRun | null;
    try {
      runId = await this.locate(item, state);
      if (!runId) return none(state.stages.gate.status === "pending" ? "The gate has not started yet" : "No gate run is known for this item");
      run = await this.deps.client.status({ run: runId });
    } catch (err) {
      if (err instanceof FactoryError && (err.code === "gate-unavailable" || err.code === "gate-failed")) return none(err.message);
      throw err;
    }
    if (!run) return none("no-mistakes has no record of this run on this machine");
    try {
      run = (await this.newerRun(item, state, run)) ?? run;
    } catch (err) {
      // Looking for a newer run is an extra: the run that is known is still worth showing.
      if (!(err instanceof FactoryError)) throw err;
    }

    // Rounds and the log are extras: a step that has none yet must not hide the run itself.
    const step = run.gate?.step ?? [...run.steps].reverse().find((s) => s.findings > 0)?.step ?? null;
    const optional = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof FactoryError && err.code === "gate-failed") return fallback;
        throw err;
      }
    };
    const rounds = step ? await optional(() => this.deps.client.rounds(run.id, step), []) : [];
    const log = run.gate ? await optional<GateLog | null>(() => this.deps.client.logs(run.id, run.gate?.step ?? ""), null) : null;

    return { available: true, reason: null, run, rounds, rounds_step: rounds.length > 0 ? step : null, log, decision: this.decisionState(state, run, log) };
  }

  /** The decision this item's worker is holding, when it matches what the run says is parked. */
  private decisionState(state: ItemState, run: GateRun, log: GateLog | null): GateDecisionState | null {
    const key = state.stages.gate.gate_key;
    const parsed = parseGateKey(key);
    const wait = run.gate;
    if (!key || !parsed || !wait || parsed.run !== run.id) return null;
    // The key names the step the gate is parked at, or, once the pipeline has applied fixes and parked again for them to be checked,
    // the state of that gate (fix_review). A worker that was not told exactly what to run asks again under the same key with -clarify.
    const clarify = parsed.step.endsWith(CLARIFY_SUFFIX);
    const named = clarify ? parsed.step.slice(0, -CLARIFY_SUFFIX.length) : parsed.step;
    if (named !== wait.step && named !== wait.status) return null;
    const unsendable = wait.findings.filter((f) => !FINDING_ID.test(f.id)).map((f) => f.id);
    return {
      key,
      step: wait.step,
      clarify,
      coverage_incomplete: wait.coverage_incomplete,
      unverified_files: log?.unverified_files ?? null,
      unsendable,
      can: { approve: true, fix: wait.findings.length > 0 && unsendable.length === 0, complete_coverage: wait.coverage_incomplete },
    };
  }

  // ---- going on without a worker ---------------------------------------------------------------------------------------

  /**
   * Whether a gate whose worker is gone can be gone on from. The gate runs in the no-mistakes daemon, which outlives the worker: a run that got
   * through its push and pull request steps has done its part, and only the worker's hand-off to the factory was lost. That is shown from the run
   * itself and from GitHub, never from anything the worker wrote. A pull request with a failing or running check, a draft, or a closed one is not gone on from.
   */
  async continuation(id: string): Promise<GateContinuation> {
    const no = (reason: string, over: Partial<GateContinuation> = {}): GateContinuation => ({ available: false, reason, pr: null, state: null, branch: null, ...over });
    const lost = (await this.deps.pipeline.get(id)).lost;
    if (lost?.stage !== "gate") return no("The gate worker is not gone, so there is nothing to continue from");
    const view = await this.view(id, { fresh: true });
    const run = view.run;
    if (!view.available || !run) return no(view.reason ?? "The gate's own run cannot be read");
    const finished = (step: string) => run.steps.some((s) => s.step === step && s.status === "completed");
    const found = { pr: run.pr, branch: run.branch || null };
    if (!run.pr) return no("The gate has not opened a pull request, so there is nothing to continue from", found);
    if (run.gate !== null || !finished("push") || !finished("pr") || run.outcome === "failed" || run.outcome === "cancelled") {
      return no("The gate has not got as far as opening its pull request, or it stopped, so there is nothing to continue from", found);
    }
    if (!this.deps.github) return no("GitHub cannot be read from here, so the pull request cannot be checked", found);
    let info: PullRequestInfo;
    try {
      info = await this.deps.github.pullRequest(run.pr);
    } catch (err) {
      if (err instanceof FactoryError) return no(`GitHub could not be read: ${err.message}`, found);
      throw err;
    }
    if (info.state === "closed") return no("The pull request was closed without being merged", found);
    if (info.state === "merged") return { available: true, reason: null, ...found, state: "merged" };
    if (info.draft) return no("The pull request is a draft", { ...found, state: "open" });
    if (info.checks === "failed") return no("A check on the pull request is failing. Look at it on GitHub", { ...found, state: "open" });
    if (info.checks === "pending") return no("The pull request's checks are still running. Continue once they have finished", { ...found, state: "open" });
    return { available: true, reason: null, ...found, state: "open" };
  }

  /** Goes on from the pull request a lost gate opened: see `continuation` for when, and `PipelineService.continueLostGate` for what it records. */
  async continueFromPullRequest(id: string): Promise<ItemView> {
    const c = await this.continuation(id);
    if (!c.available || !c.pr || !c.state) throw new FactoryError("pipeline-invalid", c.reason ?? "Nothing can be continued from the gate");
    const view = await this.deps.pipeline.continueLostGate(id, { pr: c.pr, merged: c.state === "merged", branch: c.branch });
    this.cache.delete(id);
    return view;
  }

  // ---- deciding ------------------------------------------------------------------------------------------------------------

  /**
   * Send a person's decision to the worker, as an exact command it is told to run. Everything in the command comes from the run itself
   * and is checked against it first, so nothing a model wrote (a finding's text) is ever put in it, and ids that are not plain slugs are refused.
   */
  async decide(id: string, input: unknown): Promise<GateView> {
    const parsed = DecisionSchema.safeParse(input);
    if (!parsed.success) throw new FactoryError("pipeline-invalid", "That is not a gate decision the factory can send");
    const decision = parsed.data;

    const view = await this.view(id, { fresh: true });
    const state = view.decision;
    const wait = view.run?.gate;
    if (!view.run || !wait || !state) {
      throw new FactoryError("pipeline-invalid", "No gate decision is waiting for this item. Refresh and look again");
    }

    const parts = ["no-mistakes", "axi", "respond", "--run", view.run.id, "--step", state.step, "--action", decision.action];
    let note: string;

    if (decision.action === "approve") {
      if (state.coverage_incomplete && !decision.accept_unreviewed) {
        throw new FactoryError(
          "pipeline-invalid",
          `The review did not look at ${state.unverified_files ?? "some"} files. Complete the coverage, or confirm that you accept an incomplete review`,
        );
      }
      note = state.coverage_incomplete ? "Gate decision sent: approve, accepting an incomplete review" : `Gate decision sent: approve the ${state.step} step`;
    } else if (decision.action === "complete-coverage") {
      if (!state.coverage_incomplete) throw new FactoryError("pipeline-invalid", "The gate is not offering another coverage pass");
      note = "Gate decision sent: review the remaining files";
    } else {
      if (state.unsendable.length > 0) {
        throw new FactoryError("pipeline-invalid", "A finding has an id the factory cannot put in a command. Answer this gate in the terminal");
      }
      const shown = new Set(wait.findings.map((f) => f.id));
      const fix = [...new Set(decision.findings)];
      const ignore = [...new Set(decision.ignore)];
      const unknown = [...fix, ...ignore].filter((f) => !shown.has(f));
      if (unknown.length > 0) throw new FactoryError("pipeline-invalid", `The gate shows no finding named ${unknown.join(", ")}. Refresh and look again`);
      if (fix.some((f) => ignore.includes(f))) throw new FactoryError("pipeline-invalid", "A finding cannot be both fixed and declined");
      const missing = [...shown].filter((f) => !fix.includes(f) && !ignore.includes(f));
      if (missing.length > 0) {
        throw new FactoryError("pipeline-invalid", `Decide every finding the gate shows. Not decided yet: ${missing.join(", ")}`);
      }
      parts.push("--findings", fix.join(","));
      if (ignore.length > 0) parts.push("--ignore", ignore.join(","));
      note = `Gate decision sent: fix ${fix.length}, decline ${ignore.length}`;
    }

    const text =
      `Decision from the captain for the no-mistakes gate (run ${view.run.id}, step ${state.step}). ` +
      `Run exactly this command now, with nothing added: \`${parts.join(" ")}\`. ` +
      "Never pass --yes. Then carry on as before and report the next gate or the outcome.";
    await this.deps.pipeline.steer(id, text, { answersGate: true, note });
    this.cache.delete(id);
    return this.view(id, { fresh: true });
  }
}
