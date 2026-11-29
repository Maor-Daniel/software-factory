import { describe, expect, it } from "vitest";
import { type ItemState, type StageId, attentionFor } from "../src";

const IDS: StageId[] = ["brief", "plan", "build", "gate", "pr_ci", "merge"];
function state(over: Partial<Record<StageId, { status: string; gate_key?: string }>>, stopped = false, rejected: StageId | null = null): ItemState {
  const stages = Object.fromEntries(
    IDS.map((id) => [id, { status: "pending", detail: null, task: null, gate_key: null, approved: false, since: null, ...over[id] }]),
  );
  return { stages, current: null, pr: null, stopped, rejected } as unknown as ItemState;
}

describe("attentionFor", () => {
  it.each([
    ["not started plan", { plan: { status: "pending" } }, null],
    ["running", { plan: { status: "done" }, build: { status: "running" } }, null],
    ["plan approval", { plan: { status: "awaiting-approval" } }, { level: "action", kind: "approve-plan", stage: "plan" }],
    ["merge approval", { merge: { status: "awaiting-approval" } }, { level: "action", kind: "approve-merge", stage: "merge" }],
    ["worker question", { build: { status: "needs-human" } }, { level: "action", kind: "answer", stage: "build" }],
    ["gate", { gate: { status: "needs-human", gate_key: "nm-1-review" } }, { level: "action", kind: "gate", stage: "gate" }],
    ["failed", { build: { status: "failed" } }, { level: "problem", kind: "retry", stage: "build" }],
    ["action beats failed", { build: { status: "failed" }, merge: { status: "awaiting-approval" } }, { level: "action", kind: "approve-merge", stage: "merge" }],
  ])("%s", (_n, over, want) => {
    expect(attentionFor(state(over as never))).toMatchObject(want ?? {});
    if (!want) expect(attentionFor(state(over as never))).toBeNull();
  });

  it("a stopped item only asks to be reopened, never a stale approval", () => {
    expect(attentionFor(state({ merge: { status: "awaiting-approval" } }, true, "merge"))).toMatchObject({ level: "problem", kind: "reopen", stage: "merge" });
  });
});
