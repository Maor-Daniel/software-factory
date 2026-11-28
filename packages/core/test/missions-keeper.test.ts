import { describe, expect, it } from "vitest";
import { FactoryError, PrimaryKeeper, type PrimaryState, type PrimaryStatus, backoffMs } from "../src";

const status = (state: PrimaryState): PrimaryStatus => ({ state, window: state !== "off", ready: null, dialog: null });

/** A first mate that can be told what state it reaches, and that records what the keeper asked of it. */
function setup(opts: { enabled?: boolean; wanted?: boolean; graceMs?: number; startStuckMs?: number } = {}) {
  const t = { now: 1_000_000, enabled: opts.enabled ?? true, wanted: opts.wanted ?? true };
  const log: string[] = [];
  const fake = {
    reaches: "running" as PrimaryState,
    window: false,
    fail: null as Error | null,
    async ensureRunning() {
      log.push("ensure");
      if (fake.fail) throw fake.fail;
      fake.window = fake.reaches !== "off";
      return status(fake.reaches);
    },
    async status() {
      return status(fake.window ? "running" : "off");
    },
    async stop() {
      log.push("stop");
      fake.window = false;
    },
  };
  const errors: unknown[] = [];
  const keeper = new PrimaryKeeper({ primary: fake, enabled: async () => t.enabled, wanted: () => t.wanted, graceMs: opts.graceMs ?? 600_000, startStuckMs: opts.startStuckMs, now: () => t.now, onError: (e) => errors.push(e) });
  return { t, log, fake, keeper, errors };
}

describe("backoffMs", () => {
  it("is nothing without failures, doubles from five seconds, and stops at five minutes", () => {
    expect([0, 1, 2, 3, 4].map(backoffMs)).toEqual([0, 5000, 10_000, 20_000, 40_000]);
    expect(backoffMs(7)).toBe(300_000);
    expect(backoffMs(50)).toBe(300_000);
    expect(backoffMs(-1)).toBe(0);
  });
});

describe("PrimaryKeeper", () => {
  it("starts the first mate when there is work, and leaves it alone while it keeps running", async () => {
    const { keeper, log } = setup();
    await keeper.tick();
    await keeper.tick();
    // ensureRunning is itself safe to repeat, so the keeper just keeps asking while there is work.
    expect(log).toEqual(["ensure", "ensure"]);
    expect(keeper.status()).toMatchObject({ enabled: true, state: "running", failures: 0, lastError: null });
    expect(keeper.enabledNow()).toBe(true);
  });

  it("does nothing when the settings do not ask for a first mate and none is running", async () => {
    const { keeper, log } = setup({ enabled: false });
    await keeper.tick();
    expect(log).toEqual([]);
    expect(keeper.enabledNow()).toBe(false);
    expect(keeper.status()).toMatchObject({ enabled: false, state: null });
  });

  it("stops a first mate that is running when the settings go back to the factory supervising", async () => {
    const { keeper, log, t } = setup();
    await keeper.tick();
    t.enabled = false;
    await keeper.tick();
    expect(log).toEqual(["ensure", "stop"]);
    expect(keeper.status()).toMatchObject({ enabled: false, state: null, failures: 0 });
  });

  it("does not start one with no work, and does not stop a running one until the fleet has been idle for the whole grace time", async () => {
    const { keeper, log, t } = setup({ graceMs: 600_000 });
    await keeper.tick(); // work, so it is running
    t.wanted = false;
    await keeper.tick(); // idle begins
    t.now += 599_000;
    await keeper.tick();
    expect(log).toEqual(["ensure"]);
    t.now += 1000;
    await keeper.tick();
    expect(log).toEqual(["ensure", "stop"]);
    expect(keeper.status().state).toBe("off");
    await keeper.tick();
    expect(log).toEqual(["ensure", "stop"]); // nothing left to stop, so nothing more asked
  });

  it("waits ten minutes by default before it stops an idle first mate", async () => {
    const t = { now: 0, wanted: true };
    const log: string[] = [];
    const keeper = new PrimaryKeeper({
      primary: { ensureRunning: async () => status("running"), stop: async () => void log.push("stop"), status: async () => status("running") },
      enabled: async () => true,
      wanted: () => t.wanted,
      now: () => t.now,
    });
    await keeper.tick();
    t.wanted = false;
    await keeper.tick();
    t.now = 10 * 60_000 - 1;
    await keeper.tick();
    expect(log).toEqual([]);
    t.now = 10 * 60_000;
    await keeper.tick();
    expect(log).toEqual(["stop"]);
  });

  it("starts the grace time again when work comes back before it ends", async () => {
    const { keeper, log, t } = setup({ graceMs: 600_000 });
    await keeper.tick();
    t.wanted = false;
    await keeper.tick();
    t.now += 500_000;
    t.wanted = true;
    await keeper.tick(); // work again
    t.wanted = false;
    await keeper.tick(); // idle begins afresh
    t.now += 500_000;
    await keeper.tick();
    expect(log).not.toContain("stop");
    t.now += 100_000;
    await keeper.tick();
    expect(log.filter((l) => l === "stop")).toHaveLength(1);
  });

  it("starts the first mate again when it has died, which ensureRunning does by itself", async () => {
    const { keeper, log, fake } = setup();
    await keeper.tick();
    fake.window = false; // it died
    await keeper.tick();
    expect(log).toEqual(["ensure", "ensure"]);
    expect(fake.window).toBe(true);
  });

  it("backs off when starting fails, tells whoever asked, and tries again once the wait is over", async () => {
    const { keeper, log, fake, t, errors } = setup();
    fake.fail = new FactoryError("mission-failed", "Could not start the first mate's window");
    await keeper.tick();
    expect(keeper.status()).toMatchObject({ failures: 1, lastError: "Could not start the first mate's window" });
    expect(errors).toHaveLength(1);
    t.now += 4000;
    await keeper.tick();
    expect(log).toEqual(["ensure"]); // still waiting
    t.now += 1000;
    await keeper.tick();
    expect(log).toEqual(["ensure", "ensure"]);
    expect(keeper.status().failures).toBe(2);
    t.now += 9000;
    await keeper.tick();
    expect(log).toHaveLength(2); // the wait is now ten seconds
    t.now += 1000;
    fake.fail = null;
    await keeper.tick();
    expect(keeper.status()).toMatchObject({ failures: 0, lastError: null, state: "running" });
  });

  it("counts a window that ended as soon as it started as a failure, and backs off", async () => {
    const { keeper, log, fake, t } = setup();
    fake.reaches = "off";
    await keeper.tick();
    expect(keeper.status()).toMatchObject({ failures: 1, lastError: expect.stringContaining("ended as soon as it started") });
    t.now += 1000;
    await keeper.tick();
    expect(log).toEqual(["ensure"]);
  });

  it("does not count a first mate that is starting or stopped at a dialog as a failure", async () => {
    for (const state of ["starting", "needs-you"] as const) {
      const { keeper, fake } = setup();
      fake.reaches = state;
      await keeper.tick();
      expect(keeper.status(), state).toMatchObject({ failures: 0, state });
    }
  });

  it("says so when the first mate is still starting after five minutes, and not before, without starting it again", async () => {
    const { keeper, fake, t, log } = setup();
    fake.reaches = "starting";
    await keeper.tick();
    t.now += 4 * 60_000;
    await keeper.tick();
    expect(keeper.status().lastError).toBeNull();
    t.now += 60_000;
    await keeper.tick();
    expect(keeper.status()).toMatchObject({ failures: 0, state: "starting", lastError: "The first mate has been starting for 5 minutes. Its session start has not finished, so it has not been told about its work." });
    // It is reported, not retried: the window is there and a restart would only repeat the wait.
    expect(log).toEqual(["ensure", "ensure", "ensure"]);
  });

  it("stops saying so once the first mate is running", async () => {
    const { keeper, fake, t } = setup({ startStuckMs: 60_000 });
    fake.reaches = "starting";
    await keeper.tick();
    t.now += 60_000;
    await keeper.tick();
    expect(keeper.status().lastError).toMatch(/starting for 1 minutes/);
    fake.reaches = "running";
    await keeper.tick();
    expect(keeper.status()).toMatchObject({ state: "running", lastError: null });
  });

  it("does not count the time a person takes to answer a question as time spent starting", async () => {
    const { keeper, fake, t } = setup({ startStuckMs: 5 * 60_000 });
    fake.reaches = "starting";
    await keeper.tick();
    t.now += 4 * 60_000;
    fake.reaches = "needs-you";
    await keeper.tick();
    t.now += 30 * 60_000;
    await keeper.tick();
    expect(keeper.status().lastError).toBeNull();
    fake.reaches = "starting";
    t.now += 60_000;
    await keeper.tick();
    t.now += 2 * 60_000;
    await keeper.tick();
    expect(keeper.status().lastError).toBeNull();
  });

  it("starts counting again after a failure, after the idle stop and after it is switched off", async () => {
    // Each of these would otherwise leave an old start time behind that makes a fresh start look stuck at once.
    const failed = setup({ startStuckMs: 5 * 60_000 });
    failed.fake.reaches = "starting";
    await failed.keeper.tick();
    failed.t.now += 4 * 60_000;
    failed.fake.fail = new Error("boom");
    await failed.keeper.tick();
    failed.fake.fail = null;
    failed.t.now += 10 * 60_000;
    await failed.keeper.tick();
    expect(failed.keeper.status().lastError).toBeNull();

    const idle = setup({ startStuckMs: 5 * 60_000, graceMs: 60_000 });
    idle.fake.reaches = "starting";
    await idle.keeper.tick();
    idle.t.now += 4 * 60_000;
    idle.t.wanted = false;
    await idle.keeper.tick();
    idle.t.now += 60_000;
    await idle.keeper.tick(); // stopped after the grace time
    expect(idle.log).toContain("stop");
    idle.t.wanted = true;
    await idle.keeper.tick();
    idle.t.now += 2 * 60_000;
    await idle.keeper.tick();
    expect(idle.keeper.status().lastError).toBeNull();

    const off = setup({ startStuckMs: 5 * 60_000 });
    off.fake.reaches = "starting";
    await off.keeper.tick();
    off.t.now += 4 * 60_000;
    off.t.enabled = false;
    await off.keeper.tick();
    off.t.enabled = true;
    await off.keeper.tick();
    off.t.now += 2 * 60_000;
    await off.keeper.tick();
    expect(off.keeper.status().lastError).toBeNull();
  });

  it("forgets its failures and waits when the settings are switched off", async () => {
    const { keeper, fake, t } = setup();
    fake.fail = new Error("boom");
    await keeper.tick();
    expect(keeper.status().failures).toBe(1);
    t.enabled = false;
    await keeper.tick();
    expect(keeper.status()).toMatchObject({ failures: 0, lastError: null });
    t.enabled = true;
    fake.fail = null;
    await keeper.tick(); // no wait left over from before
    expect(keeper.status().state).toBe("running");
  });

  it("reports an error from stopping, and drops a look while another is still going", async () => {
    const { keeper, fake, t } = setup();
    await keeper.tick();
    fake.stop = async () => {
      throw new Error("tmux is gone");
    };
    t.enabled = false;
    await keeper.tick();
    expect(keeper.status().lastError).toBe("tmux is gone");

    const slow = setup();
    let release: () => void = () => undefined;
    slow.fake.ensureRunning = async () => {
      slow.log.push("ensure");
      await new Promise<void>((r) => (release = r));
      return status("running");
    };
    const first = slow.keeper.tick();
    await slow.keeper.tick(); // dropped
    release();
    await first;
    expect(slow.log).toEqual(["ensure"]);
  });

  it("can be asked to hold the first mate up for a while with no work, and the idle time runs from the end of that hold", async () => {
    const { keeper, log, t } = setup({ wanted: false, graceMs: 600_000 });
    await keeper.wake(60_000);
    expect(log).toEqual(["ensure"]);
    t.now += 59_000;
    await keeper.tick();
    t.now += 700_000; // well past the grace time, but the first look after the hold is what starts the idle time
    await keeper.tick();
    expect(log).toEqual(["ensure", "ensure"]);
    expect(log).not.toContain("stop");
    t.now += 599_000;
    await keeper.tick();
    expect(log).not.toContain("stop");
    t.now += 1000;
    await keeper.tick();
    expect(log.at(-1)).toBe("stop");
  });

  it("holds for the idle grace time when it is not told how long, and does not wait out a backoff", async () => {
    const { keeper, log, fake, t } = setup({ wanted: false, graceMs: 600_000 });
    fake.fail = new Error("boom");
    await keeper.wake();
    expect(keeper.status().failures).toBe(1);
    fake.fail = null;
    await keeper.wake(); // asked again: no waiting for the backoff
    expect(keeper.status()).toMatchObject({ failures: 0, state: "running" });
    t.now += 599_000;
    await keeper.tick();
    expect(log).not.toContain("stop"); // still held
    expect(log.filter((l) => l === "ensure").length).toBeGreaterThanOrEqual(3);
  });

  it("does not hold the first mate up when the settings do not ask for one", async () => {
    const { keeper, log } = setup({ enabled: false, wanted: false });
    await keeper.wake();
    expect(log).toEqual([]);
  });

  it("runs its own loop, and stops it", async () => {
    const log: string[] = [];
    const quick = new PrimaryKeeper({
      primary: { ensureRunning: async () => (log.push("ensure"), status("running")), stop: async () => undefined, status: async () => status("running") },
      enabled: async () => true,
      wanted: () => true,
      everyMs: 10,
    });
    quick.start();
    quick.start(); // a second start does nothing
    await new Promise((r) => setTimeout(r, 60));
    expect(quick.status().running).toBe(true);
    quick.stop();
    const after = log.length;
    await new Promise((r) => setTimeout(r, 40));
    expect(log.length).toBe(after);
    expect(quick.status().running).toBe(false);
  });
});
