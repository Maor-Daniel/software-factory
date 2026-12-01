/** Most events kept for a viewer that joins late. Text is merged first, so this is rarely reached. */
export const RUN_BUFFER_LIMIT = 2000;

/** A viewer of a run: it reads what has happened so far, then what happens next, and ends when the run does. */
export interface Subscription<E> extends AsyncIterable<E> {
  /** Stops watching. The run itself goes on. */
  close(): void;
}

export interface RunInfo {
  /** Epoch milliseconds. */
  startedAt: number;
  lastEventAt: number;
  /** Whatever `describe` made of the latest event, such as the tool in use. Null when there is nothing to say. */
  activity: string | null;
}

export interface BackgroundRunsOptions<E> {
  /** Joins an event to the one before it, or null to keep them apart. It is how a thousand text deltas become one entry. */
  merge?: (prev: E, next: E) => E | null;
  /** The activity an event tells of: a string sets it, null clears it, undefined leaves it as it was. */
  describe?: (event: E) => string | null | undefined;
  limit?: number;
}

interface Viewer<E> {
  queue: E[];
  wake: (() => void) | null;
  over: boolean;
}

interface Entry<E> {
  info: RunInfo;
  buffer: E[];
  viewers: Set<Viewer<E>>;
  stop: () => void;
}

/**
 * Runs that belong to the server and not to whoever started them. A run is pumped in the background, so a closed tab, a page change or a
 * dropped connection only removes a viewer. The only things that end it are `abort` (Stop, delete) and `abortAll` (shutdown).
 * Generic over the event: the chat, the dreamer and the presentation worker all run through it.
 */
export class BackgroundRuns<E> {
  private readonly runs = new Map<string, Entry<E>>();

  constructor(private readonly opts: BackgroundRunsOptions<E> = {}) {}

  has(id: string): boolean {
    return this.runs.has(id);
  }

  info(id: string): RunInfo | null {
    const entry = this.runs.get(id);
    return entry ? { ...entry.info } : null;
  }

  ids(): string[] {
    return [...this.runs.keys()];
  }

  /**
   * Starts reading `source` in the background. `stop` ends what is behind it. The run is registered before this returns, and leaves the
   * registry once `source` is done, after every viewer has been told. Throws when the id already has a run.
   */
  start(id: string, source: AsyncIterable<E>, stop: () => void): void {
    if (this.runs.has(id)) throw new Error(`A run for ${id} is already going`);
    const now = Date.now();
    const entry: Entry<E> = { info: { startedAt: now, lastEventAt: now, activity: null }, buffer: [], viewers: new Set(), stop };
    this.runs.set(id, entry);
    void this.pump(id, entry, source);
  }

  private async pump(id: string, entry: Entry<E>, source: AsyncIterable<E>): Promise<void> {
    try {
      for await (const event of source) this.publish(entry, event);
    } catch {
      // The source reports its own failures as events. A throw here means it is gone, and the run ends the same way.
    } finally {
      this.runs.delete(id);
      for (const viewer of entry.viewers) this.end(viewer);
      entry.viewers.clear();
    }
  }

  private publish(entry: Entry<E>, event: E): void {
    const { merge, describe, limit = RUN_BUFFER_LIMIT } = this.opts;
    entry.info.lastEventAt = Date.now();
    const activity = describe?.(event);
    if (activity !== undefined) entry.info.activity = activity;
    const last = entry.buffer[entry.buffer.length - 1];
    const merged = last === undefined ? null : (merge?.(last, event) ?? null);
    if (merged !== null) entry.buffer[entry.buffer.length - 1] = merged;
    else {
      entry.buffer.push(event);
      if (entry.buffer.length > limit) entry.buffer.splice(0, entry.buffer.length - limit);
    }
    for (const viewer of entry.viewers) {
      viewer.queue.push(event);
      viewer.wake?.();
    }
  }

  private end(viewer: Viewer<E>): void {
    viewer.over = true;
    viewer.wake?.();
  }

  /** Watches a run from its start: what has happened, then what happens. Null when nothing is running for the id. */
  subscribe(id: string): Subscription<E> | null {
    const entry = this.runs.get(id);
    if (!entry) return null;
    const viewer: Viewer<E> = { queue: [...entry.buffer], wake: null, over: false };
    entry.viewers.add(viewer);
    return {
      close: () => {
        entry.viewers.delete(viewer);
        viewer.queue.length = 0;
        this.end(viewer);
      },
      [Symbol.asyncIterator]: async function* () {
        for (;;) {
          const next = viewer.queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (viewer.over) return;
          await new Promise<void>((resolve) => {
            viewer.wake = resolve;
          });
          viewer.wake = null;
        }
      },
    };
  }

  /** Ends one run, and the process behind it. Returns whether there was one. */
  abort(id: string): boolean {
    const entry = this.runs.get(id);
    if (!entry) return false;
    entry.stop();
    return true;
  }

  abortAll(): void {
    for (const id of [...this.runs.keys()]) this.abort(id);
  }
}
