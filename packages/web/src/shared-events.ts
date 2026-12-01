import type { SseMessage } from "./sse";

/**
 * A browser keeps at most 6 connections to one address open at a time, shared by every tab, and the page is served over plain HTTP, so
 * they cannot be multiplexed. A stream that stays open takes one of the 6 for as long as it lives. When enough of them do, nothing else
 * the page asks for ever leaves the browser: the pipeline sits on "Loading..." while the server answers in milliseconds.
 *
 * So the page keeps one /api/events stream for the whole browser, in two steps:
 *   1. `shareWithinTab`: everything in one tab that listens shares one stream.
 *   2. `shareAcrossTabs`: the tabs of one browser share one stream. One tab holds a Web Lock and reads the server, and it passes every
 *      event to the others over a BroadcastChannel. When that tab closes the lock moves to another tab, which takes over.
 */

/** What the page calls to listen. It starts at once and stops when `signal` aborts. */
export type Subscribe = (onMessage: (m: SseMessage) => void, onStatus: (connected: boolean) => void, signal: AbortSignal) => void;

/** Reads the stream from the server. The promise settles when it is over for good: stopped, or the server turned the token down. */
export type Connect = (onMessage: (m: SseMessage) => void, onStatus: (connected: boolean) => void, signal: AbortSignal) => Promise<void>;

/** The part of `navigator.locks` this needs. */
export interface LockLike {
  request(name: string, options: { signal: AbortSignal }, callback: () => Promise<void>): Promise<unknown>;
}

/** The part of a BroadcastChannel this needs. It never hears its own posts, and other channels of the same name in any tab do. */
export interface ChannelLike {
  listen(fn: (data: unknown) => void): void;
  post(data: unknown): void;
  close(): void;
}

export interface TabEnv {
  /** Null where the browser has no Web Locks, and the tab then reads the server on its own. */
  locks: LockLike | null;
  /** Null where the browser has no BroadcastChannel, and the tab then reads the server on its own. */
  openChannel: ((name: string) => ChannelLike) | null;
}

const LOCK_NAME = "factory-events";
const CHANNEL_NAME = "factory-events";

/** Said between tabs. `hello` is a tab that just started listening asking whoever reads the server how it is doing. */
type Wire = { kind: "hello" } | { kind: "status"; connected: boolean } | { kind: "message"; event: string; data: string };

function readWire(value: unknown): Wire | null {
  if (typeof value !== "object" || value === null) return null;
  const w = value as Record<string, unknown>;
  if (w.kind === "hello") return { kind: "hello" };
  if (w.kind === "status" && typeof w.connected === "boolean") return { kind: "status", connected: w.connected };
  if (w.kind === "message" && typeof w.event === "string" && typeof w.data === "string") return { kind: "message", event: w.event, data: w.data };
  return null;
}

/** One stream for everything in this tab that listens. It opens with the first listener and closes with the last. */
export function shareWithinTab(upstream: Subscribe): Subscribe {
  interface Listener {
    onMessage: (m: SseMessage) => void;
    onStatus: (connected: boolean) => void;
  }
  const listeners = new Set<Listener>();
  let open: { stop: AbortController } | null = null;
  // Whether the stream is up, as far as anyone has heard. Null until it says.
  let status: boolean | null = null;

  // One listener that throws must not stop the others from hearing.
  const each = (fn: (l: Listener) => void) => {
    for (const l of [...listeners]) {
      try {
        fn(l);
      } catch {
        // theirs to handle
      }
    }
  };

  return (onMessage, onStatus, signal) => {
    if (signal.aborted) return;
    const me: Listener = { onMessage, onStatus };
    listeners.add(me);
    // Someone who joins a stream that is already up is told so, because the stream will not say it again.
    if (status !== null) onStatus(status);
    if (!open) {
      const mine = { stop: new AbortController() };
      open = mine;
      status = null;
      // A stream that was closed can still be winding down. What it says after that is nobody's.
      upstream(
        (m) => {
          if (open === mine) each((l) => l.onMessage(m));
        },
        (connected) => {
          if (open !== mine) return;
          status = connected;
          each((l) => l.onStatus(connected));
        },
        mine.stop.signal,
      );
    }
    signal.addEventListener(
      "abort",
      () => {
        listeners.delete(me);
        if (listeners.size === 0 && open) {
          open.stop.abort();
          open = null;
          status = null;
        }
      },
      { once: true },
    );
  };
}

/**
 * One stream for all the tabs of a browser. Every tab that listens asks for the lock, and the one that gets it reads the server and
 * passes what it hears to the others, until it stops listening or closes. Then the next tab in line gets the lock.
 *
 * A new reader says "down" before it says "up". The events sent while nobody was reading are lost, and that is how a listener finds out
 * it should load again what it shows.
 */
export function shareAcrossTabs(connect: Connect, env: TabEnv): Subscribe {
  const { locks, openChannel } = env;
  if (!locks || !openChannel) return (onMessage, onStatus, signal) => void connect(onMessage, onStatus, signal);

  return (onMessage, onStatus, signal) => {
    let channel: ChannelLike;
    try {
      channel = openChannel(CHANNEL_NAME);
    } catch {
      void connect(onMessage, onStatus, signal);
      return;
    }

    let reading = false;
    // How the stream is doing, as this tab last heard it. A tab that reads the server hears it first hand.
    let current = false;
    const say = (connected: boolean) => {
      current = connected;
      onStatus(connected);
    };
    const post = (wire: Wire) => {
      try {
        channel.post(wire);
      } catch {
        // the channel is closed
      }
    };

    channel.listen((data) => {
      const wire = readWire(data);
      if (!wire) return;
      if (reading) {
        // Another tab has just started listening. It has missed the stream coming up, so say how it is now.
        if (wire.kind === "hello") post({ kind: "status", connected: current });
        return;
      }
      if (wire.kind === "message") onMessage({ event: wire.event, data: wire.data });
      else if (wire.kind === "status") say(wire.connected);
    });
    post({ kind: "hello" });

    const read = async (): Promise<void> => {
      reading = true;
      const stream = new AbortController();
      say(false);
      post({ kind: "status", connected: false });
      const stopped = new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      const over = connect(
        (m) => {
          onMessage(m);
          post({ kind: "message", event: m.event, data: m.data });
        },
        (connected) => {
          say(connected);
          post({ kind: "status", connected });
        },
        stream.signal,
      ).catch(() => undefined);
      // The lock is held until this tab stops listening, or the stream is over for good. Either way the next tab gets its turn.
      await Promise.race([stopped, over]);
      stream.abort();
      reading = false;
    };

    const alone = () => {
      if (!signal.aborted) void connect(onMessage, onStatus, signal);
    };
    let requested: Promise<unknown>;
    try {
      requested = locks.request(LOCK_NAME, { signal }, read);
    } catch {
      channel.close();
      alone();
      return;
    }
    requested
      .catch((err: unknown) => {
        // Aborting while waiting for the lock is how a tab that gave up leaves the queue. Anything else means locks do not work here.
        if (!(err instanceof Error && err.name === "AbortError")) alone();
      })
      .finally(() => channel.close());
  };
}

/** The browser's own locks and channels, where it has them. */
export function browserTabEnv(): TabEnv {
  const locks = typeof navigator !== "undefined" && "locks" in navigator && navigator.locks ? navigator.locks : null;
  const openChannel =
    typeof BroadcastChannel === "undefined"
      ? null
      : (name: string): ChannelLike => {
          const channel = new BroadcastChannel(name);
          return {
            listen: (fn) => {
              channel.onmessage = (e: MessageEvent) => fn(e.data);
            },
            post: (data) => channel.postMessage(data),
            close: () => channel.close(),
          };
        };
  return { locks, openChannel };
}
