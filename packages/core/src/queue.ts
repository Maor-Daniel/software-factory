const queues = new Map<string, Promise<unknown>>();

/**
 * Wraps `fn` so that at most one run is going and one is waiting. A call made while a run is going waits for the next run, which starts when that one ends,
 * and every call made in the meantime shares it. Each caller gets a result from a run that started after it asked, and a slow `fn` that many callers ask
 * for is never run side by side with itself, which is what makes a slow one slower.
 */
export function coalesced<T>(fn: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | null = null;
  let waiting: Promise<T> | null = null;
  const start = (): Promise<T> => {
    const run = (async () => fn())();
    running = run;
    const done = () => {
      if (running === run) running = null;
    };
    run.then(done, done);
    return run;
  };
  return () => {
    if (!running) return start();
    waiting ??= running
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        waiting = null;
        return start();
      });
    return waiting;
  };
}

/** Run `fn` after everything already queued for `key`, so read-modify-write sequences on one thing never interleave. */
export function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  queues.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}
