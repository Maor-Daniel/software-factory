import { describe, expect, it } from "vitest";
import {
  DEFAULT_STAGES,
  type StageEventInput,
  applyEvent,
  checkEvent,
  emptyState,
  foldEvents,
  isNoop,
  parseTaskId,
  taskIdFor,
} from "../src";

const config = DEFAULT_STAGES;

function fold(...events: StageEventInput[]) {
  return events.reduce((s, e) => applyEvent(config, s, e), emptyState(config));
}

const st = (stage: string, status: string, extra: object = {}) =>
  ({ type: "stage.status", stage, status, ...extra }) as StageEventInput;

const created = st("brief", "done");

describe("pipeline state", () => {
  it("starts with everything pending and the first stage current", () => {
    const s = emptyState(config);
    expect(s.current).toBe("brief");
    expect(Object.values(s.stages).every((x) => x.status === "pending")).toBe(true);
    expect(fold(created).current).toBe("plan");
  });

  it("current is the first stage that is not done", () => {
    const s = fold(created, st("plan", "running"), st("plan", "done"));
    expect(s.current).toBe("build");
  });

  it("folding never throws on events an older log might hold", () => {
    const odd = foldEvents(config, [
      { ts: "t", type: "stage.status", stage: "merge", status: "done" },
      { ts: "t", type: "note", text: "hello" },
    ]);
    expect(odd.stages.merge.status).toBe("done");
  });
});

describe("stage rules", () => {
  it("lets stages move only after the ones before them are done", () => {
    const s = fold(created);
    expect(checkEvent(config, s, st("plan", "running"))).toBeNull();
    expect(checkEvent(config, s, st("gate", "running"))).toMatch(/Plan must finish before Gate/);
    expect(checkEvent(config, emptyState(config), st("plan", "running"))).toMatch(/Brief must finish before Plan/);
  });

  it("holds Build and Merge for a human, per the default stage config", () => {
    const afterPlan = fold(created, st("plan", "running"), st("plan", "done"));
    expect(checkEvent(config, afterPlan, st("build", "running"))).toMatch(/needs approval/);
    expect(checkEvent(config, afterPlan, st("build", "awaiting-approval"))).toBeNull();
    // Plan is automatic, so it can never be put into an approval wait.
    expect(checkEvent(config, fold(created), st("plan", "awaiting-approval"))).toMatch(/does not need approval/);
  });

  it("only accepts an approval while the stage is waiting for one", () => {
    const approve: StageEventInput = { type: "approval", stage: "build", decision: "approved" };
    const afterPlan = fold(created, st("plan", "running"), st("plan", "done"));
    expect(checkEvent(config, afterPlan, approve)).toMatch(/not waiting for approval/);

    const waiting = applyEvent(config, afterPlan, st("build", "awaiting-approval"));
    expect(checkEvent(config, waiting, approve)).toBeNull();

    const approved = applyEvent(config, waiting, approve);
    expect(approved.stages.build.approved).toBe(true);
    expect(checkEvent(config, approved, st("build", "running"))).toBeNull();
  });

  it("an approval is spent once the stage finishes or fails, so a retry needs a new one", () => {
    let s = fold(created, st("plan", "running"), st("plan", "done"), st("build", "awaiting-approval"));
    s = applyEvent(config, s, { type: "approval", stage: "build", decision: "approved" });
    s = applyEvent(config, s, st("build", "running"));
    s = applyEvent(config, s, st("build", "failed"));
    expect(s.stages.build.approved).toBe(false);
    expect(checkEvent(config, s, st("build", "running"))).toMatch(/needs approval/);
  });

  it("a rejection stops the item until something moves it again", () => {
    let s = fold(created, st("plan", "running"), st("plan", "done"), st("build", "awaiting-approval"));
    s = applyEvent(config, s, { type: "approval", stage: "build", decision: "rejected", reason: "wrong approach" });
    expect(s.stopped).toBe(true);
    expect(s.stages.build).toMatchObject({ status: "failed", detail: "Rejected: wrong approach" });
    expect(checkEvent(config, s, st("build", "running"))).toMatch(/was rejected/);
    expect(checkEvent(config, s, { type: "approval", stage: "build", decision: "approved" })).toMatch(/was rejected/);
  });

  it("a rejection can be taken back, and only for the stage that was rejected", () => {
    let s = fold(created, st("plan", "running"), st("plan", "done"), st("build", "awaiting-approval"));
    const reopen = (stage: string): StageEventInput => ({ type: "approval", stage, decision: "reopened" }) as StageEventInput;

    expect(checkEvent(config, s, reopen("build"))).toMatch(/was not rejected/); // nothing to reopen yet
    s = applyEvent(config, s, { type: "approval", stage: "build", decision: "rejected", reason: "wrong approach" });
    expect(s).toMatchObject({ stopped: true, rejected: "build" });
    expect(checkEvent(config, s, reopen("merge"))).toMatch(/was not rejected/); // a different stage
    expect(checkEvent(config, s, reopen("build"))).toBeNull();

    s = applyEvent(config, s, reopen("build"));
    expect(s).toMatchObject({ stopped: false, rejected: null });
    expect(s.stages.build).toMatchObject({ status: "awaiting-approval", approved: false, detail: "Reopened. Approve to continue" });
    expect(s.current).toBe("build");

    // It waits for a fresh approval, then runs like any other build.
    expect(checkEvent(config, s, st("build", "running"))).toMatch(/needs approval/);
    s = applyEvent(config, s, { type: "approval", stage: "build", decision: "approved" });
    expect(checkEvent(config, s, st("build", "running"))).toBeNull();
    expect(checkEvent(config, s, reopen("build"))).toMatch(/was not rejected/); // and it cannot be reopened twice
  });

  it("while an item is stopped nothing else can be approved or rejected, and the message says how to continue", () => {
    let s = fold(created, st("plan", "running"), st("plan", "done"), st("build", "awaiting-approval"));
    s = applyEvent(config, s, { type: "approval", stage: "build", decision: "rejected" });
    expect(checkEvent(config, s, { type: "approval", stage: "build", decision: "approved" })).toBe(
      "This item was rejected. Reopen it before approving or rejecting anything else",
    );
    expect(checkEvent(config, s, { type: "approval", stage: "build", decision: "rejected" })).toMatch(/Reopen it/);
    expect(checkEvent(config, s, st("build", "running"))).toBe("This item was rejected. Reopen it before it can move on");
    // Every refusal that points at "Reopen" names a way that exists.
    expect(checkEvent(config, s, { type: "approval", stage: "build", decision: "reopened" })).toBeNull();
  });

  it("only allows sensible status changes", () => {
    const running = fold(created, st("plan", "running"));
    expect(checkEvent(config, running, st("plan", "needs-human"))).toBeNull();
    expect(checkEvent(config, running, st("plan", "done"))).toBeNull();
    expect(checkEvent(config, running, st("plan", "pending"))).toMatch(/cannot go back/);
    const pending = fold(created);
    expect(checkEvent(config, pending, st("plan", "done"))).toMatch(/cannot go from pending to done/);
    expect(checkEvent(config, pending, st("plan", "needs-human"))).toMatch(/cannot go from pending/);
    const done = fold(created, st("plan", "running"), st("plan", "done"));
    // A finished stage never goes back to running, so a replayed task.dispatched cannot undo progress.
    expect(checkEvent(config, done, st("plan", "running"))).toMatch(/cannot go from done to running/);
  });

  it("an external event may skip the approval it did not wait for", () => {
    const s = fold(
      created,
      st("plan", "running"),
      st("plan", "done"),
      st("build", "awaiting-approval"),
      { type: "approval", stage: "build", decision: "approved" },
      st("build", "running"),
      st("build", "done"),
      st("gate", "running"),
      st("gate", "done"),
      st("pr_ci", "running"),
      st("pr_ci", "done"),
      st("merge", "awaiting-approval"),
    );
    expect(checkEvent(config, s, st("merge", "done"))).toMatch(/cannot go from awaiting-approval to done/);
    expect(checkEvent(config, s, st("merge", "done", { external: true }))).toBeNull();
  });

  it("notes are always allowed", () => {
    expect(checkEvent(config, emptyState(config), { type: "note", text: "hi" })).toBeNull();
  });
});

describe("no-op detection", () => {
  it("recognises an event that would change nothing", () => {
    const s = fold(created, st("plan", "running", { task: "t1", detail: "d" }));
    expect(isNoop(s, st("plan", "running", { task: "t1", detail: "d" }))).toBe(true);
    expect(isNoop(s, st("plan", "running", { detail: "d" }))).toBe(true);
    expect(isNoop(s, st("plan", "running", { task: "t2", detail: "d" }))).toBe(false);
    expect(isNoop(s, st("plan", "running", { detail: "other" }))).toBe(false);
    expect(isNoop(s, { type: "note", text: "x" })).toBe(false);
  });
});

describe("task ids", () => {
  it("round trips the ids used for firstmate tasks", () => {
    const id = "w-0a1b2c3d";
    expect(taskIdFor(id, "plan")).toBe("w-0a1b2c3d-plan");
    expect(parseTaskId("w-0a1b2c3d-build")).toEqual({ itemId: id, role: "build", round: 1 });
    expect(taskIdFor(id, "build", 1)).toBe("w-0a1b2c3d-build");
    expect(taskIdFor(id, "build", 2)).toBe("w-0a1b2c3d-build-2");
    expect(taskIdFor(id, "plan", 3)).toBe("w-0a1b2c3d-plan");
    expect(parseTaskId("w-0a1b2c3d-build-12")).toEqual({ itemId: id, role: "build", round: 12 });
    for (const bad of ["w-0a1b2c3d-build-1", "w-0a1b2c3d-build-0", "w-0a1b2c3d-plan-2", "e3-stub", "w-0a1b2c3d", "w-0a1b2c3d-ship", "w-0A1B2C3D-plan", "x-w-0a1b2c3d-plan"]) {
      expect(parseTaskId(bad), bad).toBeNull();
    }
  });
});

describe("rounds", () => {
  const upToMerge = [
    created,
    st("plan", "running"),
    st("plan", "done"),
    { type: "approval", stage: "build", decision: "approved" } as StageEventInput,
    st("build", "running", { task: "t1" }),
    st("build", "done"),
    st("gate", "running"),
    st("gate", "done"),
    st("pr_ci", "running", { pr: "https://github.com/a/b/pull/1" }),
    st("pr_ci", "done"),
    st("merge", "awaiting-approval"),
  ];
  const round2 = { type: "round.started", round: 2, task: "t2" } as StageEventInput;

  it("starts at round 1", () => {
    expect(emptyState(config).round).toBe(1);
  });

  it("is allowed once the merge waits for approval or is done, and runs build to merge again", () => {
    const waiting = fold(...upToMerge);
    expect(checkEvent(config, waiting, round2)).toBeNull();
    const next = applyEvent(config, waiting, round2);
    expect(next.round).toBe(2);
    expect(next.current).toBe("build");
    expect(next.stages.build).toMatchObject({ status: "running", approved: true, task: "t2" });
    for (const id of ["gate", "pr_ci", "merge"] as const) expect(next.stages[id].status).toBe("pending");
    expect(next.stages.plan.status).toBe("done");
    expect(next.pr).toBe("https://github.com/a/b/pull/1");

    const merged = fold(...upToMerge, { type: "approval", stage: "merge", decision: "approved" }, st("merge", "running"), st("merge", "done"));
    expect(checkEvent(config, merged, round2)).toBeNull();
  });

  it("is refused while the PR is not ready, while merging, when stopped, and out of order", () => {
    expect(checkEvent(config, fold(created, st("plan", "running")), round2)).toMatch(/ready to merge or merged/);
    const merging = fold(...upToMerge, { type: "approval", stage: "merge", decision: "approved" }, st("merge", "running"));
    expect(checkEvent(config, merging, round2)).toMatch(/ready to merge or merged/);
    const stopped = fold(...upToMerge, { type: "approval", stage: "merge", decision: "rejected" });
    expect(checkEvent(config, stopped, round2)).toMatch(/rejected/);
    expect(checkEvent(config, fold(...upToMerge), { ...round2, round: 3 } as StageEventInput)).toMatch(/next round is 2/);
  });

  it("lets the new round go through the stages again", () => {
    const s = fold(...upToMerge, round2, st("build", "done"), st("gate", "running"));
    expect(s.current).toBe("gate");
    expect(checkEvent(config, fold(...upToMerge, round2), st("merge", "awaiting-approval"))).toMatch(/must finish before Merge/);
  });
});
