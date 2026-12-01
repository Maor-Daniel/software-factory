import { describe, expect, it } from "vitest";
import { type FleetSnapshot, type ItemState, type LostWorker, type StageId, UNLISTED_GRACE_MS, attentionFor, lostWorkerOf } from "../src";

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

describe("a worker that is gone", () => {
  const LONG_AGO = "2026-11-30T08:00:00.000Z";
  const NOW = "2026-11-30T10:00:00Z";
  type Over = Partial<Record<StageId, { status: string; task?: string; since?: string; gate_key?: string }>>;
  /** The state of an item, with the stage that is the current one worked on by a task. */
  function at(current: StageId, over: Over, extra: Partial<ItemState> = {}): ItemState {
    const base = state(Object.fromEntries(Object.entries(over).map(([k, v]) => [k, { since: LONG_AGO, ...v }])) as never);
    return { ...base, current, round: 1, ...extra } as ItemState;
  }
  const fleet = (tasks: Record<string, unknown>[], generated = NOW): FleetSnapshot => ({ schema: "fm-fleet-snapshot.v1", generated, tasks: tasks as FleetSnapshot["tasks"] });
  const row = (id: string, endpoint: unknown, extra: Record<string, unknown> = {}) => ({ id, kind: "ship", endpoint, ...extra });
  const building = (status = "running") => at("build", { plan: { status: "done" }, build: { status, task: "w-1-build" } });

  it("is a running build whose firstmate task says its terminal does not exist", () => {
    const lost = lostWorkerOf(building(), fleet([row("w-1-build", { target: "firstmate:fm-w-1-build", exists: false }, { paths: { worktree: { path: "/wt/1", present: true } } })]));
    expect(lost).toEqual({ stage: "build", task: "w-1-build", worktree: "/wt/1", restartable: true });
  });

  it.each([
    ["a terminal that is there", { exists: true }],
    ["a terminal firstmate could not look at", { exists: null }],
    ["no endpoint information at all", undefined],
  ])("is not gone for %s", (_n, endpoint) => {
    expect(lostWorkerOf(building(), fleet([row("w-1-build", endpoint)]))).toBeNull();
  });

  it("covers a worker that was waiting for a person, and a build that failed, but not a failed plan", () => {
    const gone = fleet([row("w-1-build", { exists: false }), row("w-1-plan", { exists: false })]);
    expect(lostWorkerOf(building("needs-human"), gone)).toMatchObject({ stage: "build" });
    expect(lostWorkerOf(building("failed"), gone)).toMatchObject({ stage: "build" });
    expect(lostWorkerOf(at("plan", { plan: { status: "running", task: "w-1-plan" } }), gone)).toMatchObject({ stage: "plan", restartable: true });
    expect(lostWorkerOf(at("plan", { plan: { status: "needs-human", task: "w-1-plan" } }), gone)).toMatchObject({ stage: "plan" });
    expect(lostWorkerOf(at("plan", { plan: { status: "failed", task: "w-1-plan" } }), gone)).toBeNull();
  });

  it("is not a stage that nobody works on", () => {
    const gone = fleet([row("w-1-build", { exists: false })]);
    expect(lostWorkerOf(at("build", { plan: { status: "done" }, build: { status: "awaiting-approval", task: "w-1-build" } }), gone)).toBeNull();
    expect(lostWorkerOf(at("build", { plan: { status: "done" }, build: { status: "pending" } }), gone)).toBeNull();
    expect(lostWorkerOf(at("pr_ci", { build: { status: "done" }, gate: { status: "done" }, pr_ci: { status: "running", task: "w-1-build" } }), gone)).toBeNull();
    expect(lostWorkerOf(at("merge", { merge: { status: "awaiting-approval", task: "w-1-build" } }), gone)).toBeNull();
    expect(lostWorkerOf({ ...building(), current: null }, gone)).toBeNull();
    expect(lostWorkerOf({ ...building(), stopped: true }, gone)).toBeNull();
  });

  it("is a gate whose worker is gone, and the gate is not restarted", () => {
    const gate = at("gate", { plan: { status: "done" }, build: { status: "done", task: "w-1-build" }, gate: { status: "running", task: "w-1-build" } });
    expect(lostWorkerOf(gate, fleet([row("w-1-build", { exists: false })]))).toEqual({ stage: "gate", task: "w-1-build", worktree: null, restartable: false });
  });

  it("only gives a checkout that firstmate says is still there", () => {
    const wt = (present: boolean) => fleet([row("w-1-build", { exists: false }, { paths: { worktree: { path: "/wt/1", present } } })]);
    expect(lostWorkerOf(building(), wt(true))?.worktree).toBe("/wt/1");
    expect(lostWorkerOf(building(), wt(false))?.worktree).toBeNull();
  });

  it("is a task firstmate does not list, but only once the stage has been running for a while", () => {
    const none = (generated: string) => fleet([], generated);
    const since = (iso: string) => at("build", { plan: { status: "done" }, build: { status: "running", task: "w-1-build", since: iso } });
    const startedAt = Date.parse(LONG_AGO);
    expect(lostWorkerOf(since(LONG_AGO), none(NOW))).toMatchObject({ stage: "build", worktree: null });
    // A worker that was only just started may not be in a look that was taken a moment ago.
    expect(lostWorkerOf(since(LONG_AGO), none(new Date(startedAt + UNLISTED_GRACE_MS - 1000).toISOString()))).toBeNull();
    expect(lostWorkerOf(since(LONG_AGO), none(new Date(startedAt + UNLISTED_GRACE_MS).toISOString()))).not.toBeNull();
    // Times that cannot be read say nothing.
    expect(lostWorkerOf(since(LONG_AGO), none("not a time"))).toBeNull();
    expect(lostWorkerOf(at("build", { plan: { status: "done" }, build: { status: "running", task: "w-1-build", since: undefined as never } }), none(NOW))).toBeNull();
  });

  it("shows as a problem that comes before everything else, with words the factory wrote", () => {
    const lost: LostWorker = { stage: "build", task: "w-1-build", worktree: null, restartable: true };
    const s = state({ plan: { status: "done" }, build: { status: "needs-human" }, merge: { status: "awaiting-approval" } });
    expect(attentionFor(s, lost)).toEqual({ level: "problem", kind: "worker-lost", stage: "build", label: "Worker is gone" });
    expect(attentionFor(s, { ...lost, stage: "gate", restartable: false })).toEqual({ level: "problem", kind: "gate-lost", stage: "gate", label: "Gate worker is gone" });
    expect(attentionFor(s, null)).toMatchObject({ kind: "answer" });
    expect(attentionFor(state({ plan: { status: "done" }, build: { status: "running" } }))).toBeNull();
  });

  it("is not shown on an item that was rejected, which only asks to be reopened", () => {
    const lost: LostWorker = { stage: "build", task: "w-1-build", worktree: null, restartable: true };
    expect(attentionFor(state({ build: { status: "failed" } }, true, "build"), lost)).toMatchObject({ kind: "reopen" });
  });
});
