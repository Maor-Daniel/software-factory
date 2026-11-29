import { STAGE_IDS } from "../schemas";
import type { ItemState, StageId } from "./types";

export type AttentionKind = "approve-plan" | "approve-merge" | "answer" | "gate" | "retry" | "reopen";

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
};

function make(kind: AttentionKind, stage: StageId): Attention {
  return { level: kind === "retry" || kind === "reopen" ? "problem" : "action", kind, stage, label: LABELS[kind] };
}

/**
 * What an item needs from a person, or null. One rule for the card, the count and the filter.
 * A stopped item only ever asks to be reopened, so a stale approval never shows.
 */
export function attentionFor(state: Pick<ItemState, "stages" | "stopped" | "rejected">): Attention | null {
  if (state.stopped) return make("reopen", state.rejected ?? STAGE_IDS.find((id) => state.stages[id]?.status !== "done") ?? "plan");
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
