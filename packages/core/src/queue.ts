const queues = new Map<string, Promise<unknown>>();

/** Run `fn` after everything already queued for `key`, so read-modify-write sequences on one thing never interleave. */
export function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  queues.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}
