import { describe, expect, it } from "vitest";
import {
  ASK_TEXT_LIMIT,
  DEFAULT_STAGES,
  type DeliveryMode,
  type Effect,
  type ItemState,
  type LedgerRecord,
  applyEvent,
  checkEvent,
  deriveFromLedger,
  emptyState,
  extractPrUrl,
  parseLedgerRecord,
} from "../src";
import { readFixture } from "./fixtures";

const config = DEFAULT_STAGES;
const ITEM = "w-0a1b2c3d";
const PLAN = `${ITEM}-plan`;
const BUILD = `${ITEM}-build`;
const PR = "https://github.com/acme/web/pull/7";

/** Plays ledger records and human approvals against one item, the way the service does. */
class Sim {
  state: ItemState = applyEvent(config, emptyState(config), { type: "stage.status", stage: "brief", status: "done" });
  effects: Effect[] = [];
  written: object[] = [];
  constructor(private mode: DeliveryMode = "no-mistakes") {}

  feed(role: "plan" | "build", rec: LedgerRecord) {
    const d = deriveFromLedger({ config, mode: this.mode }, this.state, role, rec);
    for (const e of d.events) {
      expect(checkEvent(config, this.state, e), JSON.stringify(e)).toBeNull();
      this.state = applyEvent(config, this.state, e);
      this.written.push(e);
    }
    this.effects.push(...d.effects);
    return d;
  }

  approve(stage: "build" | "merge") {
    this.state = applyEvent(config, this.state, { type: "approval", stage, decision: "approved" });
    this.state = applyEvent(config, this.state, { type: "stage.status", stage, status: "running" });
  }

  get status() {
    return Object.fromEntries(Object.entries(this.state.stages).map(([k, v]) => [k, v.status]));
  }
}

let ts = 1_795_600_000;
const rec = (r: Record<string, unknown>): LedgerRecord => {
  const parsed = parseLedgerRecord({ v: 1, ts: ts++, ...r });
  if (!parsed) throw new Error(`not a ledger record: ${JSON.stringify(r)}`);
  return parsed;
};
const dispatched = (task: string, kind = "ship") => rec({ event: "task.dispatched", task, kind, project: "acme-web", harness: "claude", model: null });
const status = (task: string, state: string, text = " ", key: string | null = null) => rec({ event: "task.status", task, state, key, text });

describe("plan (scout) task", () => {
  it("runs, finishes, saves the plan and asks for approval to build", () => {
    const sim = new Sim();
    sim.feed("plan", dispatched(PLAN, "scout"));
    expect(sim.status.plan).toBe("running");

    sim.feed("plan", status(PLAN, "working", " reading the repo"));
    expect(sim.status.plan).toBe("running");

    const done = sim.feed("plan", status(PLAN, "done", " plan written to report.md"));
    expect(done.effects).toEqual([{ type: "save-plan", task: PLAN }]);
    expect(sim.status).toMatchObject({ plan: "done", build: "awaiting-approval" });
    expect(sim.state.current).toBe("build");
  });

  it("flags a scout that needs a decision, is blocked or failed, and recovers", () => {
    const sim = new Sim();
    sim.feed("plan", dispatched(PLAN, "scout"));
    sim.feed("plan", status(PLAN, "needs-decision", " which database?"));
    expect(sim.state.stages.plan).toMatchObject({ status: "needs-human", detail: "Scout needs a decision" });
    sim.feed("plan", status(PLAN, "resolved"));
    expect(sim.status.plan).toBe("running");
    sim.feed("plan", status(PLAN, "blocked"));
    expect(sim.state.stages.plan.detail).toBe("Scout reports it is blocked");
    sim.feed("plan", status(PLAN, "failed"));
    expect(sim.status.plan).toBe("failed");
  });
});

describe("a state the engine does not know, such as the first mate's captain-held", () => {
  it("leaves a scout that is waiting for a person waiting, and does not start a scout that has not started", () => {
    const sim = new Sim();
    sim.feed("plan", dispatched(PLAN, "scout"));
    sim.feed("plan", status(PLAN, "needs-decision", " which database?"));
    for (const state of ["captain-held", "something-new"]) {
      const d = sim.feed("plan", status(PLAN, state, " held for the captain", "q1"));
      expect(d.events, state).toEqual([]);
      expect(sim.state.stages.plan, state).toMatchObject({ status: "needs-human", detail: "Scout needs a decision" });
    }
    sim.feed("plan", status(PLAN, "resolved"));
    expect(sim.status.plan).toBe("running");

    const fresh = new Sim();
    expect(fresh.feed("plan", status(PLAN, "captain-held")).events).toEqual([]);
    expect(fresh.status.plan).toBe("pending");
  });

  it("leaves a build worker that is waiting for a person waiting, at every stage it can wait in", () => {
    const sim = new Sim();
    sim.feed("plan", dispatched(PLAN, "scout"));
    sim.feed("plan", status(PLAN, "done"));
    sim.approve("build");
    sim.feed("build", dispatched(BUILD));
    sim.feed("build", status(BUILD, "needs-decision", " which database?", "q1"));
    expect(sim.status.build).toBe("needs-human");
    const d = sim.feed("build", status(BUILD, "captain-held", " held for the captain", "q1"));
    expect(d.events).toEqual([]);
    expect(sim.status.build).toBe("needs-human");
    sim.feed("build", status(BUILD, "working"));
    expect(sim.status.build).toBe("running");
  });

  it("does not start a build that has not started, even when its approval is already given", () => {
    const sim = new Sim();
    sim.feed("plan", dispatched(PLAN, "scout"));
    sim.feed("plan", status(PLAN, "done"));
    expect(sim.feed("build", status(BUILD, "captain-held")).events).toEqual([]);
    expect(sim.status.build).toBe("awaiting-approval");

    sim.state = applyEvent(config, sim.state, { type: "approval", stage: "build", decision: "approved" });
    expect(sim.feed("build", status(BUILD, "captain-held")).events).toEqual([]);
    expect(sim.status.build).toBe("awaiting-approval");
    // A state that does say the worker is going does start it.
    expect(sim.feed("build", status(BUILD, "working")).events).toHaveLength(1);
    expect(sim.status.build).toBe("running");
  });
});

describe("build worker", () => {
  function readyToBuild() {
    const sim = new Sim();
    sim.feed("plan", dispatched(PLAN, "scout"));
    sim.feed("plan", status(PLAN, "done"));
    sim.approve("build");
    return sim;
  }

  it("goes Build, Gate, PR and CI, Merge, asking a human only where the stage config says so", () => {
    const sim = readyToBuild();
    sim.feed("build", dispatched(BUILD));
    sim.feed("build", status(BUILD, "working", " setup complete"));
    expect(sim.status).toMatchObject({ build: "running", gate: "pending" });

    // First done without a PR: the build is finished and the gate must be started.
    const nudge = sim.feed("build", status(BUILD, "done", " implemented, nothing pushed yet"));
    expect(nudge.effects).toEqual([{ type: "nudge-gate", task: BUILD }]);
    expect(sim.status).toMatchObject({ build: "done", gate: "running" });

    // The gate asks a human.
    sim.feed("build", status(BUILD, "needs-decision", " ask-user findings=a,b", "nm-RUN1-review"));
    expect(sim.state.stages.gate).toMatchObject({ status: "needs-human", gate_key: "nm-RUN1-review" });
    sim.feed("build", status(BUILD, "resolved", " fix a, ignore b", "nm-RUN1-review"));
    expect(sim.state.stages.gate).toMatchObject({ status: "running", gate_key: null });

    // The worker's handoff names the PR.
    const handoff = sim.feed("build", status(BUILD, "done", ` PR ${PR} checks green`));
    expect(handoff.effects).toEqual([{ type: "pr-check", task: BUILD, pr: PR }]);
    expect(sim.status).toMatchObject({ gate: "done", pr_ci: "running" });
    expect(sim.state.pr).toBe(PR);

    // fm-pr-check registers it.
    sim.feed("build", rec({ event: "task.pr_ready", task: BUILD, pr: PR }));
    expect(sim.status).toMatchObject({ pr_ci: "done", merge: "awaiting-approval" });

    // A human approves; the merge happens.
    sim.approve("merge");
    sim.feed("build", rec({ event: "task.merged", task: BUILD, via: "pr", pr: PR }));
    expect(sim.status).toEqual({ brief: "done", plan: "done", build: "done", gate: "done", pr_ci: "done", merge: "done" });
    expect(sim.state.current).toBeNull();
    sim.feed("build", rec({ event: "task.cleaned_up", task: BUILD }));
    expect(sim.state.current).toBeNull();
  });

  it("replays the real ledger from the M0 spike to a finished item", () => {
    const sim = readyToBuild();
    const lines = readFixture("fm-fleet-ledger.replayed.jsonl").trim().split("\n");
    expect(lines).toHaveLength(9);
    for (const line of lines) {
      const raw = JSON.parse(line) as Record<string, unknown>;
      raw.task = BUILD; // the spike's task id stands in for this item's build task
      const r = parseLedgerRecord(raw);
      expect(r, line).not.toBeNull();
      sim.feed("build", r as LedgerRecord);
    }
    expect(sim.status).toEqual({ brief: "done", plan: "done", build: "done", gate: "done", pr_ci: "done", merge: "done" });
    expect(sim.state.pr).toBe("https://github.com/example/throwaway/pull/1");
  });

  it("does nothing the second time it sees the same records", () => {
    const sim = readyToBuild();
    const records = [
      dispatched(BUILD),
      status(BUILD, "working"),
      status(BUILD, "done", " finished"),
      status(BUILD, "needs-decision", " x", "nm-R-review"),
      status(BUILD, "resolved", " y", "nm-R-review"),
      status(BUILD, "done", ` PR ${PR} checks green`),
      rec({ event: "task.pr_ready", task: BUILD, pr: PR }),
    ];
    for (const r of records) sim.feed("build", r);
    const before = JSON.stringify(sim.state);
    const writtenBefore = sim.written.length;
    const effectsBefore = sim.effects.length;

    for (const r of records) sim.feed("build", r);
    expect(sim.written).toHaveLength(writtenBefore);
    expect(sim.effects).toHaveLength(effectsBefore);
    expect(JSON.stringify(sim.state)).toBe(before);
  });

  it("copes with a status line that arrives before its task.dispatched record", () => {
    const sim = readyToBuild();
    sim.feed("build", status(BUILD, "working", " setup complete"));
    expect(sim.status.build).toBe("running");
    sim.feed("build", dispatched(BUILD)); // late and a duplicate in effect
    expect(sim.status.build).toBe("running");
  });

  it("will not start building before a human approved it", () => {
    const sim = new Sim();
    sim.feed("plan", status(PLAN, "done"));
    expect(sim.status.build).toBe("awaiting-approval");
    sim.feed("build", dispatched(BUILD));
    sim.feed("build", status(BUILD, "working"));
    expect(sim.status.build).toBe("awaiting-approval");
  });

  it("marks the active stage when the worker needs a decision, is blocked or fails", () => {
    const sim = readyToBuild();
    sim.feed("build", dispatched(BUILD));
    sim.feed("build", status(BUILD, "needs-decision", " which library?"));
    expect(sim.state.stages.build).toMatchObject({ status: "needs-human", detail: "Worker needs a decision" });
    sim.feed("build", status(BUILD, "resolved"));
    expect(sim.status.build).toBe("running");
    sim.feed("build", status(BUILD, "blocked"));
    expect(sim.state.stages.build.detail).toBe("Worker reports it is blocked");
    sim.feed("build", status(BUILD, "working"));
    expect(sim.status.build).toBe("running");
    sim.feed("build", status(BUILD, "failed"));
    expect(sim.status.build).toBe("failed");
  });

  it("keeps a gate decision's detail when a snapshot replays the same status without its key", () => {
    const sim = readyToBuild();
    sim.feed("build", dispatched(BUILD));
    sim.feed("build", status(BUILD, "done", " built"));
    sim.feed("build", status(BUILD, "needs-decision", " ask-user findings=a", "nm-RUN1-review"));
    const before = JSON.stringify(sim.state.stages.gate);
    const written = sim.written.length;

    // Snapshot rows carry no key: this is what reconcile feeds in every 30 seconds.
    sim.feed("build", status(BUILD, "needs-decision", " ask-user findings=a"));
    sim.feed("build", status(BUILD, "blocked", " same"));
    expect(JSON.stringify(sim.state.stages.gate)).toBe(before);
    expect(sim.state.stages.gate).toMatchObject({ detail: "The review gate needs a decision", gate_key: "nm-RUN1-review" });
    expect(sim.written).toHaveLength(written);
  });

  it("shows a merge done on GitHub, outside the factory, as done", () => {
    const sim = readyToBuild();
    sim.feed("build", dispatched(BUILD));
    sim.feed("build", status(BUILD, "done", ` PR ${PR} checks green`));
    sim.feed("build", rec({ event: "task.pr_ready", task: BUILD, pr: PR }));
    expect(sim.status.merge).toBe("awaiting-approval");
    sim.feed("build", rec({ event: "task.merged", task: BUILD, via: "pr", pr: PR }));
    expect(sim.status.merge).toBe("done");
  });

  it("asks for the build worker to be torn down when its PR is merged, once, whoever merged it", () => {
    for (const viaFactory of [true, false]) {
      const sim = readyToBuild();
      sim.feed("build", dispatched(BUILD));
      sim.feed("build", status(BUILD, "done", ` PR ${PR} checks green`));
      sim.feed("build", rec({ event: "task.pr_ready", task: BUILD, pr: PR }));
      expect(sim.effects.filter((e) => e.type === "tidy"), "not before the merge").toEqual([]);
      if (viaFactory) sim.approve("merge");
      const merged = rec({ event: "task.merged", task: BUILD, via: "pr", pr: PR });
      expect(sim.feed("build", merged).effects).toEqual([{ type: "tidy", task: BUILD, reason: "merged" }]);
      expect(sim.feed("build", merged).effects, "a replay changes nothing").toEqual([]);
      expect(sim.feed("build", rec({ event: "task.cleaned_up", task: BUILD })).effects).toEqual([]);
    }
  });

  it("asks for nothing when a merge on GitHub cannot be recorded because the item was rejected", () => {
    const sim = readyToBuild();
    sim.feed("build", dispatched(BUILD));
    sim.feed("build", status(BUILD, "done", ` PR ${PR} checks green`));
    sim.feed("build", rec({ event: "task.pr_ready", task: BUILD, pr: PR }));
    sim.state = applyEvent(config, sim.state, { type: "approval", stage: "merge", decision: "rejected" });
    const merged = sim.feed("build", rec({ event: "task.merged", task: BUILD, via: "pr", pr: PR }));
    expect(merged.events).toEqual([]);
    expect(merged.effects).toEqual([]);
    expect(sim.status.merge).not.toBe("done");
  });

  it("skips the gate outside no-mistakes mode", () => {
    const sim = new Sim("direct-pr");
    sim.feed("plan", status(PLAN, "done"));
    sim.approve("build");
    sim.feed("build", dispatched(BUILD));
    const done = sim.feed("build", status(BUILD, "done", " finished"));
    expect(done.effects).toEqual([]);
    expect(sim.state.stages.gate).toMatchObject({ status: "done", detail: "Gate not used in direct-pr mode" });
  });

  it("never copies worker text into stored events", () => {
    const sim = readyToBuild();
    const secret = "SENTINEL-do-not-store-this";
    sim.feed("build", dispatched(BUILD));
    sim.feed("build", status(BUILD, "needs-decision", ` ${secret}`));
    sim.feed("build", status(BUILD, "blocked", ` ${secret}`));
    sim.feed("build", status(BUILD, "resolved", ` ${secret}`));
    sim.feed("build", status(BUILD, "done", ` ${secret} PR ${PR}`));
    expect(JSON.stringify(sim.written)).not.toContain(secret);
    expect(sim.state.pr).toBe(PR);
  });
});

describe("asks", () => {
  function readyToBuild() {
    const sim = new Sim();
    sim.feed("plan", dispatched(PLAN, "scout"));
    sim.feed("plan", status(PLAN, "done"));
    sim.approve("build");
    return sim;
  }

  it("carries a question as an ask without changing the events, with ANSI and control characters removed and the text clipped", () => {
    const sim = readyToBuild();
    sim.feed("build", dispatched(BUILD));
    const d = sim.feed("build", status(BUILD, "needs-decision", ` \u001b[31mshould I use sqlite\u001b[0m\u0007 or postgres?\u0000`, "q-1"));
    expect(d.events).toHaveLength(1);
    expect(d.ask).toEqual({ action: "set", ask: { kind: "question", text: "should I use sqlite or postgres?", key: "q-1", at: expect.any(Number) } });

    const long = sim.feed("build", status(BUILD, "blocked", ` ${"x".repeat(5000)}`));
    expect(long.ask?.action === "set" && long.ask.ask.text.length).toBe(ASK_TEXT_LIMIT + 3);
    expect(long.ask?.action === "set" && long.ask.ask.kind).toBe("blocked");
  });

  it("gives no ask for a gate decision, and clears it on resolved, working, done and failed", () => {
    const sim = readyToBuild();
    sim.feed("build", dispatched(BUILD));
    expect(sim.feed("build", status(BUILD, "needs-decision", " ask-user findings=a", "nm-RUN1-review")).ask).toEqual({ action: "clear" });
    for (const state of ["resolved", "working", "paused", "done", "failed"]) expect(sim.feed("build", status(BUILD, state, " x")).ask, state).toEqual({ action: "clear" });
    expect(sim.feed("build", dispatched(BUILD)).ask).toBeNull();
  });

  it("covers the plan scout too", () => {
    const sim = new Sim();
    sim.feed("plan", dispatched(PLAN, "scout"));
    expect(sim.feed("plan", status(PLAN, "needs-decision", " which database?")).ask).toMatchObject({ action: "set", ask: { kind: "question", text: "which database?" } });
    expect(sim.feed("plan", status(PLAN, "working")).ask).toEqual({ action: "clear" });
  });
});

describe("ledger records", () => {
  it("parses every record of the real stand-in ledger and drops unknown events", () => {
    const parsed = readFixture("fm-fleet-ledger.live-stub.jsonl")
      .trim()
      .split("\n")
      .map((l) => parseLedgerRecord(JSON.parse(l)));
    expect(parsed.every((r) => r !== null)).toBe(true);
    expect(parsed.map((r) => r?.event)).toContain("task.cleaned_up");
    expect(parseLedgerRecord({ v: 1, ts: 1, event: "task.future_thing", task: "x" })).toBeNull();
    expect(parseLedgerRecord({ v: 1, ts: 1, event: "task.status", task: "x" })).toBeNull(); // no state
    expect(parseLedgerRecord("nope")).toBeNull();
    // Unknown extra members are kept out of the way, not rejected.
    expect(parseLedgerRecord({ v: 1, ts: 1, event: "task.cleaned_up", task: "x", extra: 1 })).not.toBeNull();
  });

  it("finds a GitHub PR URL in worker text and nothing else", () => {
    expect(extractPrUrl(` PR ${PR} checks green`)).toBe(PR);
    expect(extractPrUrl(`see ${PR}.`)).toBe(PR);
    expect(extractPrUrl("no link here")).toBeNull();
    expect(extractPrUrl("https://example.com/acme/web/pull/7")).toBeNull();
    expect(extractPrUrl(undefined)).toBeNull();
  });
});
