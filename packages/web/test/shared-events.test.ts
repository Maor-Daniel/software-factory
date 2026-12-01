import { describe, expect, it } from "vitest";
import { shareAcrossTabs, shareWithinTab, type ChannelLike, type Connect, type LockLike, type Subscribe, type TabEnv } from "../src/shared-events";
import type { SseMessage } from "../src/sse";

/** Let the lock manager and the channels deliver what they were given. */
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** Web Locks as a browser has them, for one name: one holder at a time, a queue, and a waiting request leaves when its signal aborts. */
function fakeLocks(): LockLike {
  const queue: { callback: () => Promise<void>; resolve: (v: unknown) => void; reject: (e: unknown) => void; signal: AbortSignal }[] = [];
  let held = false;
  const pump = () => {
    if (held) return;
    const next = queue.shift();
    if (!next) return;
    held = true;
    void next.callback().then(
      (v) => {
        held = false;
        next.resolve(v);
        pump();
      },
      (e) => {
        held = false;
        next.reject(e);
        pump();
      },
    );
  };
  return {
    request: (_name, { signal }, callback) =>
      new Promise((resolve, reject) => {
        const abort = () => {
          const at = queue.findIndex((q) => q.signal === signal);
          if (at === -1) return;
          queue.splice(at, 1);
          reject(new DOMException("aborted", "AbortError"));
        };
        if (signal.aborted) return reject(new DOMException("aborted", "AbortError"));
        signal.addEventListener("abort", abort, { once: true });
        queue.push({ callback, resolve, reject, signal });
        pump();
      }),
  };
}

/** BroadcastChannel as a browser has it: a post reaches every other channel of the same name, later, and never the poster. */
function fakeChannels() {
  const open = new Set<{ fn: ((data: unknown) => void) | null; closed: boolean }>();
  return (): ChannelLike => {
    const me = { fn: null as ((data: unknown) => void) | null, closed: false };
    open.add(me);
    return {
      listen: (fn) => {
        me.fn = fn;
      },
      post: (data) => {
        if (me.closed) throw new Error("closed");
        for (const other of open) if (other !== me) queueMicrotask(() => !other.closed && other.fn?.(structuredClone(data)));
      },
      close: () => {
        me.closed = true;
        open.delete(me);
      },
    };
  };
}

/** The server: every tab that reads it opens a stream here, and a test says what it sends. */
function fakeServer() {
  const streams: { onMessage: (m: SseMessage) => void; onStatus: (c: boolean) => void; signal: AbortSignal; end: () => void }[] = [];
  const connect: Connect = (onMessage, onStatus, signal) =>
    new Promise<void>((resolve) => {
      const end = () => resolve();
      streams.push({ onMessage, onStatus, signal, end });
      signal.addEventListener("abort", end, { once: true });
    });
  return { streams, connect };
}

/** A tab: what it hears, and the way to stop listening. */
function listen(subscribe: Subscribe) {
  const messages: SseMessage[] = [];
  const statuses: boolean[] = [];
  const ctl = new AbortController();
  subscribe((m) => messages.push(m), (c) => statuses.push(c), ctl.signal);
  return { messages, statuses, stop: () => ctl.abort() };
}

describe("shareWithinTab", () => {
  function fakeUpstream() {
    const calls: { onMessage: (m: SseMessage) => void; onStatus: (c: boolean) => void; signal: AbortSignal }[] = [];
    const upstream: Subscribe = (onMessage, onStatus, signal) => void calls.push({ onMessage, onStatus, signal });
    return { calls, subscribe: shareWithinTab(upstream) };
  }

  it("opens one stream for many listeners and closes it with the last", () => {
    const { calls, subscribe } = fakeUpstream();
    const a = listen(subscribe);
    const b = listen(subscribe);
    expect(calls).toHaveLength(1);
    a.stop();
    expect(calls[0]?.signal.aborted).toBe(false);
    b.stop();
    expect(calls[0]?.signal.aborted).toBe(true);
    listen(subscribe);
    expect(calls).toHaveLength(2);
  });

  it("fans a message and a status out to every listener", () => {
    const { calls, subscribe } = fakeUpstream();
    const a = listen(subscribe);
    const b = listen(subscribe);
    calls[0]?.onStatus(true);
    calls[0]?.onMessage({ event: "item.updated", data: "{}" });
    expect(a.messages).toEqual([{ event: "item.updated", data: "{}" }]);
    expect(b.messages).toEqual([{ event: "item.updated", data: "{}" }]);
    expect(a.statuses).toEqual([true]);
    expect(b.statuses).toEqual([true]);
  });

  it("tells a listener that joins a stream that is already up", () => {
    const { calls, subscribe } = fakeUpstream();
    listen(subscribe);
    expect(listen(subscribe).statuses).toEqual([]);
    calls[0]?.onStatus(true);
    expect(listen(subscribe).statuses).toEqual([true]);
    calls[0]?.onStatus(false);
    expect(listen(subscribe).statuses).toEqual([false]);
  });

  it("does not let one listener that throws stop the others", () => {
    const { calls, subscribe } = fakeUpstream();
    const ctl = new AbortController();
    subscribe(() => {
      throw new Error("boom");
    }, () => undefined, ctl.signal);
    const ok = listen(subscribe);
    calls[0]?.onMessage({ event: "x", data: "{}" });
    expect(ok.messages).toHaveLength(1);
  });

  it("ignores what a stream says after it was closed, and starts fresh for the next listener", () => {
    const { calls, subscribe } = fakeUpstream();
    listen(subscribe).stop();
    const next = listen(subscribe);
    expect(calls).toHaveLength(2);
    calls[0]?.onMessage({ event: "old", data: "{}" });
    calls[0]?.onStatus(true);
    expect(next.messages).toEqual([]);
    expect(next.statuses).toEqual([]);
    calls[1]?.onMessage({ event: "new", data: "{}" });
    expect(next.messages).toEqual([{ event: "new", data: "{}" }]);
  });

  it("does nothing for a listener that is already stopped", () => {
    const { calls, subscribe } = fakeUpstream();
    const ctl = new AbortController();
    ctl.abort();
    subscribe(() => undefined, () => undefined, ctl.signal);
    expect(calls).toHaveLength(0);
  });
});

describe("shareAcrossTabs", () => {
  /** Several tabs of one browser: the same lock and the same channels, and a tab of its own for each. */
  function browser(tabs: number) {
    const server = fakeServer();
    const env: TabEnv = { locks: fakeLocks(), openChannel: fakeChannels() };
    return { server, tabs: Array.from({ length: tabs }, () => shareAcrossTabs(server.connect, env)) };
  }

  it("reads the server once for all the tabs", async () => {
    const { server, tabs } = browser(4);
    tabs.forEach((t) => listen(t));
    await tick();
    expect(server.streams).toHaveLength(1);
  });

  it("hands every event the one stream gets to every tab, and says when it is up", async () => {
    const { server, tabs } = browser(3);
    const heard = tabs.map((t) => listen(t));
    await tick();
    server.streams[0]?.onStatus(true);
    server.streams[0]?.onMessage({ event: "item.updated", data: '{"id":"w-1"}' });
    await tick();
    for (const h of heard) {
      expect(h.messages).toEqual([{ event: "item.updated", data: '{"id":"w-1"}' }]);
      expect(h.statuses.at(-1)).toBe(true);
    }
  });

  it("tells a tab that opens later that the stream is up", async () => {
    const { server, tabs } = browser(2);
    listen(tabs[0] as Subscribe);
    await tick();
    server.streams[0]?.onStatus(true);
    await tick();
    const late = listen(tabs[1] as Subscribe);
    await tick();
    expect(late.statuses).toEqual([true]);
    expect(server.streams).toHaveLength(1);
  });

  it("moves to another tab when the one that reads closes, and says there was a gap", async () => {
    const { server, tabs } = browser(3);
    const [first, second, third] = tabs.map((t) => listen(t)) as [ReturnType<typeof listen>, ReturnType<typeof listen>, ReturnType<typeof listen>];
    await tick();
    server.streams[0]?.onStatus(true);
    await tick();
    expect(second.statuses.at(-1)).toBe(true);

    first.stop();
    await tick();
    expect(server.streams[0]?.signal.aborted).toBe(true);
    expect(server.streams).toHaveLength(2);

    // The new reader says down, then up, so what was missed in between gets loaded again.
    server.streams[1]?.onStatus(true);
    await tick();
    for (const h of [second, third]) expect(h.statuses.slice(-3)).toEqual([true, false, true]);
    server.streams[1]?.onMessage({ event: "item.created", data: "{}" });
    await tick();
    expect(second.messages.at(-1)).toEqual({ event: "item.created", data: "{}" });
    expect(third.messages.at(-1)).toEqual({ event: "item.created", data: "{}" });
    // The tab that stopped hears nothing more.
    expect(first.messages).toEqual([]);
  });

  it("does not read the server for a tab that stopped listening while it waited", async () => {
    const { server, tabs } = browser(2);
    listen(tabs[0] as Subscribe);
    const waiting = listen(tabs[1] as Subscribe);
    await tick();
    waiting.stop();
    await tick();
    expect(server.streams).toHaveLength(1);
  });

  it("lets the next tab try when the stream is over for good, as when the server refuses the token", async () => {
    const { server, tabs } = browser(2);
    listen(tabs[0] as Subscribe);
    listen(tabs[1] as Subscribe);
    await tick();
    server.streams[0]?.end();
    await tick();
    expect(server.streams).toHaveLength(2);
  });

  it("reads the server on its own where there are no locks or no channels", async () => {
    for (const env of [{ locks: null, openChannel: fakeChannels() }, { locks: fakeLocks(), openChannel: null }] satisfies TabEnv[]) {
      const server = fakeServer();
      const a = listen(shareAcrossTabs(server.connect, env));
      const b = listen(shareAcrossTabs(server.connect, env));
      await tick();
      expect(server.streams).toHaveLength(2);
      server.streams[0]?.onMessage({ event: "x", data: "{}" });
      expect(a.messages).toHaveLength(1);
      expect(b.messages).toHaveLength(0);
    }
  });

  it("reads the server on its own when the locks refuse", async () => {
    const server = fakeServer();
    const env: TabEnv = {
      locks: {
        request: () => {
          throw new DOMException("not allowed", "SecurityError");
        },
      },
      openChannel: fakeChannels(),
    };
    listen(shareAcrossTabs(server.connect, env));
    await tick();
    expect(server.streams).toHaveLength(1);
  });

  it("ignores something on the channel that is not one of its messages", async () => {
    const server = fakeServer();
    const openChannel = fakeChannels();
    const env: TabEnv = { locks: fakeLocks(), openChannel };
    listen(shareAcrossTabs(server.connect, env));
    const follower = listen(shareAcrossTabs(server.connect, env));
    const stranger = openChannel();
    stranger.post("nonsense");
    stranger.post({ kind: "message", event: 5, data: {} });
    stranger.post({ kind: "status" });
    stranger.post(null);
    await tick();
    expect(follower.messages).toEqual([]);
    expect(follower.statuses).toEqual([false]);
  });
});

describe("shareWithinTab over shareAcrossTabs", () => {
  it("keeps one stream for a tab and a second tab, and closes it only when both are done", async () => {
    const server = fakeServer();
    const env: TabEnv = { locks: fakeLocks(), openChannel: fakeChannels() };
    const tabA = shareWithinTab(shareAcrossTabs(server.connect, env));
    const tabB = shareWithinTab(shareAcrossTabs(server.connect, env));
    const a1 = listen(tabA);
    const a2 = listen(tabA);
    const b1 = listen(tabB);
    const b2 = listen(tabB);
    await tick();
    expect(server.streams).toHaveLength(1);
    server.streams[0]?.onMessage({ event: "item.updated", data: "{}" });
    await tick();
    for (const h of [a1, a2, b1, b2]) expect(h.messages).toHaveLength(1);
    a1.stop();
    a2.stop();
    await tick();
    expect(server.streams).toHaveLength(2);
    b1.stop();
    await tick();
    expect(server.streams[1]?.signal.aborted).toBe(false);
    b2.stop();
    await tick();
    expect(server.streams[1]?.signal.aborted).toBe(true);
  });
});
