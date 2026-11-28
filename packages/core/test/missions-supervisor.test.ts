import { chmod, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type FleetLedgerTail, type LedgerRecord, MissionSupervisor, parseLedgerRecord } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const record = (task: string): LedgerRecord => {
  const parsed = parseLedgerRecord({ v: 1, ts: 1_795_600_000, event: "task.dispatched", task, kind: "ship", project: "p", harness: "h", model: null });
  if (!parsed) throw new Error("bad record");
  return parsed;
};

/** A ledger tail that hands out what it is given and records whether its position was saved. */
function fakeTail(batches: LedgerRecord[][] = []) {
  const log: string[] = [];
  const tail = {
    poll: async () => {
      const records = batches.shift() ?? [];
      log.push(`poll ${records.length}`);
      return { records, skipped: 0, commit: async () => void log.push("commit") };
    },
  } as unknown as FleetLedgerTail;
  return { tail, log };
}

const until = async (check: () => Promise<boolean>, what: string) => {
  // Ten seconds, because starting a script is slow while the whole suite is running.
  for (let i = 0; i < 333; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`timed out waiting for ${what}`);
};

/** A stand-in for fm-watch-arm.sh: it notes that it started, then waits as the real one does until something happens. */
async function standInWatcher() {
  const dir = await tempDir();
  const marks = path.join(dir, "started.log");
  const script = path.join(dir, "fm-watch-arm.sh");
  await writeFile(script, `#!/bin/sh\necho started >> "${marks}"\nexec sleep 60\n`);
  await chmod(script, 0o755);
  const starts = async () => (await readFile(marks, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  return { script, starts };
}

describe("following the ledger", () => {
  it("hands the new records over first and saves the read position only after that", async () => {
    const { tail, log } = fakeTail([[record("w-0a1b2c3d-build")]]);
    const seen: string[] = [];
    const supervisor = new MissionSupervisor({
      tail,
      onRecords: async (records) => {
        log.push("handle");
        seen.push(...records.map((r) => r.task));
      },
      onReconcile: async () => undefined,
    });
    await supervisor.pollLedger();
    expect(seen).toEqual(["w-0a1b2c3d-build"]);
    expect(log).toEqual(["poll 1", "handle", "commit"]);
    expect(supervisor.status().lastLedgerAt).not.toBeNull();
  });

  it("saves the position when there was nothing new, and does not call the handler", async () => {
    const { tail, log } = fakeTail();
    let handled = 0;
    const supervisor = new MissionSupervisor({ tail, onRecords: async () => void handled++, onReconcile: async () => undefined });
    await supervisor.pollLedger();
    expect(handled).toBe(0);
    expect(log).toEqual(["poll 0", "commit"]);
  });

  it("does not save the position when the handler failed, reports it, and reads the same records again next time", async () => {
    const { tail, log } = fakeTail();
    const errors: string[] = [];
    let fail = true;
    const supervisor = new MissionSupervisor({
      tail,
      onRecords: async () => {
        if (fail) throw new Error("the item could not be read");
      },
      onReconcile: async () => undefined,
      onError: (err, where) => errors.push(`${where}: ${(err as Error).message}`),
    });
    // The tail would give the same record again, because its position was never saved.
    const batch = [record("w-0a1b2c3d-build")];
    (tail as unknown as { poll: () => Promise<unknown> }).poll = async () => {
      log.push("poll 1");
      return { records: batch, skipped: 0, commit: async () => void log.push("commit") };
    };
    await supervisor.pollLedger();
    expect(log).toEqual(["poll 1"]);
    expect(errors).toEqual(["ledger: the item could not be read"]);
    expect(supervisor.status()).toMatchObject({ lastError: "ledger: the item could not be read", lastLedgerAt: null });
    fail = false;
    await supervisor.pollLedger();
    expect(log).toEqual(["poll 1", "poll 1", "commit"]);
  });

  it("drops a look that comes while the last one is still going", async () => {
    const { tail, log } = fakeTail([[record("w-0a1b2c3d-build")]]);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const supervisor = new MissionSupervisor({ tail, onRecords: async () => gate, onReconcile: async () => undefined });
    const first = supervisor.pollLedger();
    await supervisor.pollLedger();
    expect(log).toEqual(["poll 1"]);
    release();
    await first;
    expect(log).toEqual(["poll 1", "commit"]);
  });
});

describe("reconciling", () => {
  it("heals from the snapshot when asked, says when it last did, and drops a look that overlaps", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let runs = 0;
    const supervisor = new MissionSupervisor({
      tail: fakeTail().tail,
      onRecords: async () => undefined,
      onReconcile: async () => {
        runs++;
        await gate;
      },
    });
    expect(supervisor.status().lastReconcileAt).toBeNull();
    const first = supervisor.reconcile();
    await supervisor.reconcile();
    expect(runs).toBe(1);
    release();
    await first;
    expect(supervisor.status().lastReconcileAt).not.toBeNull();
  });

  it("reports a failure and carries on", async () => {
    const errors: string[] = [];
    let fail = true;
    const supervisor = new MissionSupervisor({
      tail: fakeTail().tail,
      onRecords: async () => undefined,
      onReconcile: async () => {
        if (fail) throw new Error("fleet unreadable");
      },
      onError: (_err, where) => errors.push(where),
    });
    await supervisor.reconcile();
    expect(errors).toEqual(["reconcile"]);
    expect(supervisor.status()).toMatchObject({ lastError: "reconcile: fleet unreadable", lastReconcileAt: null });
    fail = false;
    await supervisor.reconcile();
    expect(supervisor.status().lastReconcileAt).not.toBeNull();
  });
});

describe("the supervision watcher", () => {
  // A look at the ledger arms the watcher, because the loop that follows it is what keeps it armed.
  const running = (supervisor: MissionSupervisor) => supervisor.status().watcherRunning;

  it("is armed by the first look while the supervisor runs and wants it, and is killed when the supervisor stops", async () => {
    const watcher = await standInWatcher();
    const supervisor = new MissionSupervisor({
      tail: fakeTail().tail,
      onRecords: async () => undefined,
      onReconcile: async () => undefined,
      watcher: { script: watcher.script, env: { PATH: "/usr/bin:/bin" } },
      ledgerEveryMs: 3_600_000,
      reconcileEveryMs: 3_600_000,
    });
    supervisor.start();
    await until(async () => (await watcher.starts()) === 1, "the watcher to start");
    expect(running(supervisor)).toBe(true);
    supervisor.stop();
    expect(running(supervisor)).toBe(false);
    expect(supervisor.status().running).toBe(false);
  });

  it("is not armed while the factory is told not to, as when a first mate arms firstmate's own, and is armed as soon as the factory is told to", async () => {
    const watcher = await standInWatcher();
    let wanted = false;
    const supervisor = new MissionSupervisor({
      tail: fakeTail().tail,
      onRecords: async () => undefined,
      onReconcile: async () => undefined,
      watcher: { script: watcher.script, env: { PATH: "/usr/bin:/bin" } },
      shouldWatch: () => wanted,
      ledgerEveryMs: 3_600_000,
      reconcileEveryMs: 3_600_000,
    });
    supervisor.start();
    await new Promise((r) => setTimeout(r, 300));
    await supervisor.pollLedger();
    await supervisor.pollLedger();
    expect(await watcher.starts()).toBe(0);
    expect(running(supervisor)).toBe(false);

    // The rollback: the first mate is switched off, so the factory takes the watcher back at its next look.
    wanted = true;
    await supervisor.pollLedger();
    await until(async () => (await watcher.starts()) === 1, "the watcher to start");
    expect(running(supervisor)).toBe(true);
    supervisor.stop();
  });

  it("is armed once, however many looks there are while it runs", async () => {
    const watcher = await standInWatcher();
    const supervisor = new MissionSupervisor({
      tail: fakeTail().tail,
      onRecords: async () => undefined,
      onReconcile: async () => undefined,
      watcher: { script: watcher.script, env: { PATH: "/usr/bin:/bin" } },
      ledgerEveryMs: 3_600_000,
      reconcileEveryMs: 3_600_000,
    });
    supervisor.start();
    await until(async () => (await watcher.starts()) === 1, "the watcher to start");
    await supervisor.pollLedger();
    await supervisor.pollLedger();
    await new Promise((r) => setTimeout(r, 200));
    expect(await watcher.starts()).toBe(1);
    supervisor.stop();
  });

  it("is never armed before the supervisor is started or after it is stopped, and never when there is no watcher to arm", async () => {
    const watcher = await standInWatcher();
    const options = { tail: fakeTail().tail, onRecords: async () => undefined, onReconcile: async () => undefined, ledgerEveryMs: 3_600_000, reconcileEveryMs: 3_600_000 };
    const idle = new MissionSupervisor({ ...options, watcher: { script: watcher.script, env: { PATH: "/usr/bin:/bin" } } });
    await idle.pollLedger();
    expect(await watcher.starts()).toBe(0);
    idle.start();
    await until(async () => (await watcher.starts()) === 1, "the watcher to start");
    idle.stop();
    await idle.pollLedger();
    await new Promise((r) => setTimeout(r, 200));
    expect(await watcher.starts()).toBe(1);

    const errors: string[] = [];
    const none = new MissionSupervisor({ ...options, onError: (_err, where) => errors.push(where) });
    none.start();
    // The loop's own first look comes before this one, which would be dropped while it is still going.
    await new Promise((r) => setTimeout(r, 200));
    await none.pollLedger();
    expect(running(none)).toBe(false);
    expect(errors).toEqual([]);
    expect(none.status().lastError).toBeNull();
    none.stop();
  });

  it("is reported, and not thrown, when it cannot be started", async () => {
    const errors: string[] = [];
    const supervisor = new MissionSupervisor({
      tail: fakeTail().tail,
      onRecords: async () => undefined,
      onReconcile: async () => undefined,
      watcher: { script: "/nonexistent/fm-watch-arm.sh", env: { PATH: "/usr/bin:/bin" } },
      onError: (_err, where) => errors.push(where),
      ledgerEveryMs: 3_600_000,
      reconcileEveryMs: 3_600_000,
    });
    supervisor.start();
    await until(async () => errors.includes("watcher"), "the failure to be reported");
    expect(supervisor.status().lastError).toMatch(/^watcher: /);
    expect(running(supervisor)).toBe(false);
    supervisor.stop();
  });
});
