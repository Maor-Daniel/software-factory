import type { FirstMatePrimary, PrimaryState } from "./firstmate/primary";

export interface KeeperOptions {
  primary: Pick<FirstMatePrimary, "ensureRunning" | "stop" | "status">;
  /** Whether the settings say a first mate supervises the crew. Read on every look, so a switch takes effect within moments. */
  enabled(): Promise<boolean>;
  /** Whether any task is in flight. */
  wanted(): boolean;
  /** How long the fleet must have been idle before the first mate is stopped, so it does not start and stop with every short job. */
  graceMs?: number;
  everyMs?: number;
  /** How long the first mate may stay in "starting" before the keeper says so. */
  startStuckMs?: number;
  now?: () => number;
  onError?(err: unknown): void;
}

export interface KeeperStatus {
  enabled: boolean;
  /** The keeper's own loop is going. */
  running: boolean;
  state: PrimaryState | null;
  lastError: string | null;
  /** Starts that failed or ended at once, one after the other. It backs off while this is above zero. */
  failures: number;
}

const DEFAULT_GRACE_MS = 10 * 60_000;
/**
 * A session start that has not finished after this long is not slow, it is stuck: firstmate ends its own after two minutes and then never records
 * that it finished. It takes about 17 seconds on a machine at full speed, and far longer when the machine is throttled, as in Low Power Mode.
 */
const DEFAULT_START_STUCK_MS = 5 * 60_000;
const BACKOFF_BASE_MS = 5000;
const BACKOFF_MAX_MS = 5 * 60_000;

/** How long to wait before trying to start again after this many failures in a row. */
export function backoffMs(failures: number): number {
  return failures <= 0 ? 0 : Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
}

/**
 * Keeps the first mate running while there is work and stops it when there is none for a while. It starts it again if it dies, backing off when
 * it keeps dying at once. If the settings go back to the factory supervising, it stops the first mate, which is the rollback.
 * It only brings the first mate to a running state. Everything the first mate does after that is its own.
 */
export class PrimaryKeeper {
  private timer: NodeJS.Timeout | null = null;
  private loop = false;
  private busy = false;
  private enabled = false;
  private idleSince: number | null = null;
  private retryAt = 0;
  private failures = 0;
  private state: PrimaryState | null = null;
  private lastError: string | null = null;
  private holdUntil = 0;
  /** When the first mate was first seen starting, until it is running, stopped at a dialog or gone. */
  private startingSince: number | null = null;

  constructor(private readonly opts: KeeperOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * Asks for the first mate to run for a while even though no task is in flight, as when someone has left it a note and it has to be up to read it.
   * It looks at once, and after that the idle grace time runs from the end of the hold.
   */
  wake(forMs: number = this.opts.graceMs ?? DEFAULT_GRACE_MS): Promise<void> {
    this.holdUntil = this.now() + forMs;
    this.retryAt = 0;
    return this.tick();
  }

  /** The last setting read, which is what the supervisor asks before it arms the factory's own watcher. */
  enabledNow(): boolean {
    return this.enabled;
  }

  status(): KeeperStatus {
    return { enabled: this.enabled, running: this.loop, state: this.state, lastError: this.lastError, failures: this.failures };
  }

  start(): void {
    if (this.loop) return;
    this.loop = true;
    const next = () => {
      if (!this.loop) return;
      this.timer = setTimeout(async () => {
        await this.tick();
        next();
      }, this.opts.everyMs ?? 5000);
      this.timer.unref();
    };
    void this.tick().then(next);
  }

  stop(): void {
    this.loop = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * Starting is normal for a while: firstmate's session start reads the whole fleet. A first mate that is still starting after minutes is stuck,
   * and nothing else says so, because the window is there and nothing has failed. Waiting for a person at a dialog is not starting.
   */
  private startStuck(state: PrimaryState): string | null {
    if (state !== "starting") {
      this.startingSince = null;
      return null;
    }
    this.startingSince ??= this.now();
    const waited = this.now() - this.startingSince;
    if (waited < (this.opts.startStuckMs ?? DEFAULT_START_STUCK_MS)) return null;
    return `The first mate has been starting for ${Math.round(waited / 60_000)} minutes. Its session start has not finished, so it has not been told about its work.`;
  }

  private fail(err: unknown): void {
    this.startingSince = null;
    this.failures++;
    this.lastError = err instanceof Error ? err.message : String(err);
    this.retryAt = this.now() + backoffMs(this.failures);
    this.opts.onError?.(err);
  }

  /** One look: start, leave alone or stop the first mate, as the settings and the work say. Overlapping looks are dropped. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.enabled = await this.opts.enabled();
      if (!this.enabled) return await this.switchedOff();
      if (this.opts.wanted() || this.now() < this.holdUntil) {
        this.idleSince = null;
        if (this.now() < this.retryAt) return;
        const status = await this.opts.primary.ensureRunning();
        this.state = status.state;
        // A window that is gone straight after it was started is a failure, however quietly it happened.
        if (status.state === "off") this.fail(new Error("The first mate's window ended as soon as it started"));
        else {
          this.failures = 0;
          this.lastError = this.startStuck(status.state);
        }
        return;
      }
      this.idleSince ??= this.now();
      if (this.now() - this.idleSince >= (this.opts.graceMs ?? DEFAULT_GRACE_MS)) {
        const status = await this.opts.primary.status();
        if (status.window) await this.opts.primary.stop();
        this.state = "off";
        this.failures = 0;
        this.startingSince = null;
      }
    } catch (err) {
      this.fail(err);
    } finally {
      this.busy = false;
    }
  }

  /** The settings no longer ask for a first mate, so a running one is stopped and the keeper forgets what it was doing. */
  private async switchedOff(): Promise<void> {
    this.idleSince = null;
    this.retryAt = 0;
    this.failures = 0;
    this.lastError = null;
    this.startingSince = null;
    const status = await this.opts.primary.status();
    if (status.window) await this.opts.primary.stop();
    this.state = null;
  }
}
