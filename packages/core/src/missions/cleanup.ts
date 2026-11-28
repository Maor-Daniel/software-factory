import { FactoryError } from "../errors";
import { serial } from "../queue";
import type { FirstmateScripts } from "./firstmate/scripts";
import type { TidyReason } from "./housekeeping";

/** "held" is a worker firstmate would not tear down, with its reason. `repeated` is the same reason as the last try, so there is nothing new to say. */
export type CleanupResult = { outcome: "done" } | { outcome: "held"; why: string; repeated: boolean };

export interface CleanerDeps {
  scripts: Pick<FirstmateScripts, "teardown" | "attestNoCaptainCalls">;
  /** How long a worker that could not be torn down is left alone before it is tried again. Ten minutes unless a test says otherwise. */
  retryAfterMs?: number;
  now?: () => number;
}

/**
 * Tears down a finished worker itself, so its pool worktree is free for the next one.
 * Every worker holds one of a fixed number of worktrees until it is torn down, and a pool that is full stops every new build, so this cannot wait
 * for a first mate to get round to it. It uses firstmate's own teardown, never forced: firstmate refuses a worktree that holds work which has not landed,
 * and a refusal is kept and said, never overridden. A scout is first said to have no open question for the captain, which firstmate refuses to say
 * while one is open.
 */
export class WorkerCleaner {
  private readonly held = new Map<string, { why: string; at: number }>();

  constructor(private readonly deps: CleanerDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Null when the worker was held a moment ago and is not tried again yet. One teardown runs at a time, because they share the pool and its locks. */
  async tidy(task: string, reason: TidyReason): Promise<CleanupResult | null> {
    const before = this.held.get(task);
    if (before && this.now() - before.at < (this.deps.retryAfterMs ?? 600_000)) return null;
    return serial("worker-cleanup", async () => {
      try {
        if (reason === "plan-saved") await this.deps.scripts.attestNoCaptainCalls(task);
        await this.deps.scripts.teardown(task);
        this.held.delete(task);
        return { outcome: "done" } as const;
      } catch (err) {
        const why = err instanceof FactoryError ? err.message : "an unexpected error";
        this.held.set(task, { why, at: this.now() });
        return { outcome: "held", why, repeated: before?.why === why } as const;
      }
    });
  }
}
