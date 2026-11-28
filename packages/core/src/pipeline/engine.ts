import { type StagesConfig } from "../schemas";
import type { ItemState, StageEvent, StageEventInput, StageId, StageState, StageStatus } from "./types";

type StatusEvent = Extract<StageEvent, { type: "stage.status" }>;

function blank(): StageState {
  return { status: "pending", detail: null, task: null, gate_key: null, approved: false, since: null };
}

export function emptyState(config: StagesConfig): ItemState {
  const stages = {} as Record<StageId, StageState>;
  for (const s of config.stages) stages[s.id] = blank();
  return { round: 1, stages, current: config.stages[0]?.id ?? null, pr: null, stopped: false, rejected: null };
}

/** The stages a build worker drives, which a new round runs again. */
const ROUND_STAGES: StageId[] = ["build", "gate", "pr_ci", "merge"];

function currentStage(config: StagesConfig, stages: Record<StageId, StageState>): StageId | null {
  for (const s of config.stages) if (stages[s.id]?.status !== "done") return s.id;
  return null;
}

/** Apply one event. Folding never throws: a log written by an older or newer factory must still be readable. */
export function applyEvent(config: StagesConfig, state: ItemState, event: StageEvent | (StageEventInput & { ts?: string })): ItemState {
  const stages = { ...state.stages };
  let pr = state.pr;
  let stopped = state.stopped;
  let rejected = state.rejected;
  let round = state.round;
  const ts = "ts" in event && event.ts ? event.ts : null;

  if (event.type === "round.started") {
    round = event.round;
    for (const id of ROUND_STAGES) if (stages[id]) stages[id] = blank();
    if (stages.build) stages.build = { ...blank(), status: "running", detail: "Worker is making the changes you asked for", task: event.task, approved: true, since: ts };
    stopped = false;
    rejected = null;
  } else if (event.type === "stage.status") {
    const prev = stages[event.stage] ?? blank();
    stages[event.stage] = {
      status: event.status,
      detail: event.detail ?? null,
      task: event.task ?? prev.task,
      gate_key: event.status === "needs-human" ? (event.gate_key ?? prev.gate_key) : null,
      approved: event.status === "pending" || event.status === "awaiting-approval" || event.status === "failed" ? false : prev.approved,
      since: ts,
    };
    if (event.pr) pr = event.pr;
    if (event.status === "running" || event.status === "done") {
      stopped = false;
      rejected = null;
    }
  } else if (event.type === "approval") {
    const prev = stages[event.stage] ?? blank();
    if (event.decision === "approved") {
      stages[event.stage] = { ...prev, approved: true, since: ts ?? prev.since };
    } else if (event.decision === "rejected") {
      stages[event.stage] = {
        ...prev,
        status: "failed",
        detail: event.reason ? `Rejected: ${event.reason}` : "Rejected",
        approved: false,
        since: ts ?? prev.since,
      };
      stopped = true;
      rejected = event.stage;
    } else {
      // Reopened: the human took the rejection back, so the stage waits for approval again.
      stages[event.stage] = { ...prev, status: "awaiting-approval", detail: "Reopened. Approve to continue", approved: false, since: ts ?? prev.since };
      stopped = false;
      rejected = null;
    }
  }
  return { round, stages, current: currentStage(config, stages), pr, stopped, rejected };
}

export function foldEvents(config: StagesConfig, events: StageEvent[]): ItemState {
  return events.reduce((state, e) => applyEvent(config, state, e), emptyState(config));
}

function stageIndex(config: StagesConfig, id: StageId): number {
  return config.stages.findIndex((s) => s.id === id);
}

/** True when the event would not change anything, so it need not be written. */
export function isNoop(state: ItemState, event: StageEventInput): boolean {
  if (event.type !== "stage.status") return false;
  const s = state.stages[event.stage];
  if (!s) return false;
  return (
    s.status === event.status &&
    s.detail === (event.detail ?? null) &&
    (event.task === undefined || s.task === event.task) &&
    (event.status !== "needs-human" || event.gate_key === undefined || s.gate_key === event.gate_key) &&
    (event.pr === undefined || state.pr === event.pr)
  );
}

const FROM: Record<StageStatus, StageStatus[]> = {
  pending: [],
  "awaiting-approval": ["pending", "failed"],
  running: ["pending", "awaiting-approval", "needs-human", "failed", "running"],
  "needs-human": ["running", "needs-human"],
  done: ["running", "needs-human", "done"],
  failed: ["running", "needs-human", "awaiting-approval", "failed"],
};

/** Why an event is not allowed, or null when it is. The log only ever contains events that pass this check. */
export function checkEvent(config: StagesConfig, state: ItemState, event: StageEventInput): string | null {
  if (event.type === "note") return null;

  if (event.type === "round.started") {
    if (state.stopped) return "This item was rejected. Reopen it before asking for changes";
    const merge = state.stages.merge?.status;
    if (merge !== "awaiting-approval" && merge !== "done") return "Changes can be asked for once the PR is ready to merge or merged";
    if (event.round !== state.round + 1) return `The next round is ${state.round + 1}`;
    return null;
  }

  const idx = stageIndex(config, event.stage);
  if (idx === -1) return `Unknown stage: ${event.stage}`;
  const stage = config.stages[idx];
  const here = state.stages[event.stage];
  if (!stage || !here) return `Unknown stage: ${event.stage}`;

  if (event.type === "approval") {
    if (event.decision === "reopened") {
      return state.rejected === event.stage ? null : `${stage.title} was not rejected, so there is nothing to reopen`;
    }
    if (state.stopped) return "This item was rejected. Reopen it before approving or rejecting anything else";
    if (here.status !== "awaiting-approval") return `${stage.title} is not waiting for approval`;
    return null;
  }

  if (state.stopped && event.status !== "failed") return "This item was rejected. Reopen it before it can move on";
  if (event.status === "pending") return "A stage cannot go back to pending";

  const earlier = config.stages.slice(0, idx);
  const blocker = earlier.find((s) => state.stages[s.id]?.status !== "done");
  if (blocker) return `${blocker.title} must finish before ${stage.title}`;

  if (!event.external && !FROM[event.status].includes(here.status)) {
    return `${stage.title} cannot go from ${here.status} to ${event.status}`;
  }
  if (event.status === "awaiting-approval" && stage.approval_to_enter !== "manual") {
    return `${stage.title} does not need approval`;
  }
  if (event.status === "running" && stage.approval_to_enter === "manual" && !here.approved && !event.external) {
    return `${stage.title} needs approval before it can start`;
  }
  return null;
}
