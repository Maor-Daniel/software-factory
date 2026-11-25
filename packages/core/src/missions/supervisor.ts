import { type ChildProcess, spawn } from "node:child_process";
import type { FleetLedgerTail } from "./firstmate/ledger";
import type { LedgerRecord } from "./firstmate/records";

export interface WatcherConfig {
  /** Absolute path of fm-watch-arm.sh. */
  script: string;
  env: NodeJS.ProcessEnv;
}

export interface SupervisorOptions {
  tail: FleetLedgerTail;
  /** Called with new ledger records. The read position is saved only after this resolves. */
  onRecords(records: LedgerRecord[]): Promise<void>;
  /** Called periodically to heal anything the ledger dropped. */
  onReconcile(): Promise<void>;
  ledgerEveryMs?: number;
  reconcileEveryMs?: number;
  onError?(err: unknown, where: "ledger" | "reconcile" | "watcher"): void;
  /** When set, fm-watch-arm.sh is kept armed while `shouldWatch()` is true. */
  watcher?: WatcherConfig;
  shouldWatch?(): boolean;
}

export interface SupervisorStatus {
  running: boolean;
  lastLedgerAt: string | null;
  lastReconcileAt: string | null;
  lastError: string | null;
  watcherRunning: boolean;
}

/**
 * Keeps the pipeline in step with firstmate: follows the ledger often, reconciles from the snapshot now and then, and (optionally)
 * keeps firstmate's supervision watcher armed, re-arming it after every wake as the contract describes.
 * Every step is guarded so one failure is reported and the loop carries on.
 */
export class MissionSupervisor {
  private running = false;
  private timers = new Set<NodeJS.Timeout>();
  private busy = { ledger: false, reconcile: false };
  private watcherProc: ChildProcess | null = null;
  private watcherDelay = 1000;
  private lastLedgerAt: string | null = null;
  private lastReconcileAt: string | null = null;
  private lastError: string | null = null;

  constructor(private readonly opts: SupervisorOptions) {}

  status(): SupervisorStatus {
    return {
      running: this.running,
      lastLedgerAt: this.lastLedgerAt,
      lastReconcileAt: this.lastReconcileAt,
      lastError: this.lastError,
      watcherRunning: this.watcherProc !== null,
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = (fn: () => Promise<void>, ms: number) => {
      const run = async () => {
        if (!this.running) return;
        await fn();
        if (!this.running) return;
        const t = setTimeout(() => {
          this.timers.delete(t);
          void run();
        }, ms);
        t.unref();
        this.timers.add(t);
      };
      void run();
    };
    loop(() => this.pollLedger(), this.opts.ledgerEveryMs ?? 3000);
    loop(() => this.reconcile(), this.opts.reconcileEveryMs ?? 30_000);
  }

  stop(): void {
    this.running = false;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.watcherProc?.kill();
    this.watcherProc = null;
  }

  private fail(err: unknown, where: "ledger" | "reconcile" | "watcher"): void {
    this.lastError = `${where}: ${err instanceof Error ? err.message : String(err)}`;
    this.opts.onError?.(err, where);
  }

  /** Read new ledger records once. Overlapping calls are dropped, so a slow handler cannot pile up work. */
  async pollLedger(): Promise<void> {
    if (this.busy.ledger) return;
    this.busy.ledger = true;
    try {
      const batch = await this.opts.tail.poll();
      if (batch.records.length > 0) await this.opts.onRecords(batch.records);
      await batch.commit();
      this.lastLedgerAt = new Date().toISOString();
      this.ensureWatcher();
    } catch (err) {
      this.fail(err, "ledger");
    } finally {
      this.busy.ledger = false;
    }
  }

  async reconcile(): Promise<void> {
    if (this.busy.reconcile) return;
    this.busy.reconcile = true;
    try {
      await this.opts.onReconcile();
      this.lastReconcileAt = new Date().toISOString();
    } catch (err) {
      this.fail(err, "reconcile");
    } finally {
      this.busy.reconcile = false;
    }
  }

  private ensureWatcher(): void {
    const w = this.opts.watcher;
    if (!w || !this.running || this.watcherProc || !(this.opts.shouldWatch?.() ?? true)) return;
    const armedAt = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(w.script, [], { env: w.env, stdio: ["ignore", "ignore", "ignore"] });
    } catch (err) {
      this.fail(err, "watcher");
      return;
    }
    this.watcherProc = child;
    child.once("error", (err) => {
      this.watcherProc = null;
      this.fail(err, "watcher");
    });
    child.once("exit", () => {
      this.watcherProc = null;
      if (!this.running) return;
      // A wake means something happened: look right away. A watcher that dies at once is not re-armed in a tight loop.
      const lived = Date.now() - armedAt;
      this.watcherDelay = lived < 2000 ? Math.min(this.watcherDelay * 2, 60_000) : 1000;
      void this.pollLedger();
      const t = setTimeout(() => {
        this.timers.delete(t);
        this.ensureWatcher();
      }, this.watcherDelay);
      t.unref();
      this.timers.add(t);
    });
  }
}
