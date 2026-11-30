import { type FleetSnapshot, endpointGone } from "../missions/firstmate/snapshot";
import { STAGE_IDS } from "../schemas";
import type { ItemState, StageId } from "./types";

export type AttentionKind = "approve-plan" | "approve-merge" | "answer" | "gate" | "retry" | "reopen" | "worker-lost" | "gate-lost";

/** "action" waits for a person and is counted. "problem" is shown but not counted: the item is not waiting on a decision. */
export type AttentionLevel = "action" | "problem";

export interface Attention {
  level: AttentionLevel;
  kind: AttentionKind;
  stage: StageId;
  /** Written by the factory, never worker text. */
  label: string;
}

const LABELS: Record<AttentionKind, string> = {
  "approve-plan": "Approve the plan",
  "approve-merge": "Approve the merge",
  answer: "Answer the worker",
  gate: "Decide the gate",
  retry: "Stage failed",
  reopen: "Stopped",
  "worker-lost": "Worker is gone",
  "gate-lost": "Gate worker is gone",
};

const PROBLEMS = new Set<AttentionKind>(["retry", "reopen", "worker-lost", "gate-lost"]);

function make(kind: AttentionKind, stage: StageId): Attention {
  return { level: PROBLEMS.has(kind) ? "problem" : "action", kind, stage, label: LABELS[kind] };
}

/**
 * A stage that a worker should be working on, whose worker is gone: its terminal no longer exists, as after the Mac was restarted
 * and the terminals firstmate keeps under /tmp were wiped. The log still says the stage runs, and nothing will ever change that by itself.
 */
export interface LostWorker {
  stage: "plan" | "build" | "gate";
  /** The firstmate task that was doing the work. For a gate it is the build worker's, which runs the gate. */
  task: string;
  /** The worker's checkout, when firstmate says it is still on disk. */
  worktree: string | null;
  /**
   * Whether the factory starts this worker again by itself. A plan scout and a build worker, yes.
   * A gate worker, no: its build is finished and committed, and every step of the gate is run and answered inside that worker's own terminal.
   */
  restartable: boolean;
}

/** How long a stage has to have been running before a task that firstmate does not list at all counts as gone, so a worker that is still being started is not. */
export const UNLISTED_GRACE_MS = 2 * 60_000;

function listedNoLonger(since: string | null, generated: string): boolean {
  const from = since ? Date.parse(since) : Number.NaN;
  const seen = Date.parse(generated);
  return Number.isFinite(from) && Number.isFinite(seen) && seen - from >= UNLISTED_GRACE_MS;
}

/**
 * The worker the item's current stage is waiting on, when it is gone, or null. Gone means firstmate lists the task and says its terminal does not
 * exist, or it does not list the task at all for long enough (the record was removed, or a restart stopped the old worker and could not start a new one).
 * A terminal firstmate could not look at is not gone. Only the stages a worker drives count, and a failed Plan does not: Start plan goes on from that.
 */
export function lostWorkerOf(state: Pick<ItemState, "stages" | "current" | "stopped">, fleet: Pick<FleetSnapshot, "generated" | "tasks">): LostWorker | null {
  const stage = state.current;
  if (state.stopped || (stage !== "plan" && stage !== "build" && stage !== "gate")) return null;
  const s = state.stages[stage];
  if (!s?.task) return null;
  const waiting = s.status === "running" || s.status === "needs-human" || (s.status === "failed" && stage !== "plan");
  if (!waiting) return null;
  const row = fleet.tasks.find((t) => t.id === s.task);
  if (!(row ? endpointGone(row) : listedNoLonger(s.since, fleet.generated))) return null;
  const wt = row?.paths?.worktree;
  return { stage, task: s.task, worktree: wt?.path && wt.present !== false ? wt.path : null, restartable: stage !== "gate" };
}

/**
 * What an item needs from a person, or null. One rule for the card, the count and the filter.
 * A stopped item only ever asks to be reopened, so a stale approval never shows.
 * A worker that is gone comes before everything else: whatever it was waiting for cannot be answered, and a stage that says "running" is not.
 */
export function attentionFor(state: Pick<ItemState, "stages" | "stopped" | "rejected">, lost: LostWorker | null = null): Attention | null {
  if (state.stopped) return make("reopen", state.rejected ?? STAGE_IDS.find((id) => state.stages[id]?.status !== "done") ?? "plan");
  if (lost) return make(lost.restartable ? "worker-lost" : "gate-lost", lost.stage);
  let failed: StageId | null = null;
  for (const stage of STAGE_IDS) {
    const s = state.stages[stage];
    if (!s) continue;
    if (s.status === "needs-human") return make(s.gate_key ? "gate" : "answer", stage);
    if (s.status === "awaiting-approval") return make(stage === "merge" ? "approve-merge" : "approve-plan", stage);
    if (s.status === "failed" && !failed) failed = stage;
  }
  return failed ? make("retry", failed) : null;
}
