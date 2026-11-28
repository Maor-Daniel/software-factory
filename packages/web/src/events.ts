import { useEffect, useRef } from "react";
import { subscribe } from "./api";
import type { SseMessage } from "./sse";

export type EventListener = (m: SseMessage | "reconnected") => void;
type Subscribe = (onMessage: (m: SseMessage) => void, onStatus: (connected: boolean) => void, signal: AbortSignal) => void;

/** One /api/events stream shared by everyone who listens: it opens with the first listener and closes with the last. */
export function createEventHub(subscribeFn: Subscribe) {
  const listeners = new Set<EventListener>();
  let ctl: AbortController | null = null;
  return {
    add(fn: EventListener): () => void {
      listeners.add(fn);
      if (!ctl) {
        const mine = (ctl = new AbortController());
        let seen = false;
        let dropped = false;
        subscribeFn(
          (m) => listeners.forEach((l) => l(m)),
          (connected) => {
            if (!connected) dropped = true;
            // Events sent while the stream was down are never replayed, so a listener reloads what it shows.
            else if (seen && dropped) listeners.forEach((l) => l("reconnected"));
            if (connected) {
              seen = true;
              dropped = false;
            }
          },
          mine.signal,
        );
      }
      return () => {
        listeners.delete(fn);
        if (listeners.size === 0) {
          ctl?.abort();
          ctl = null;
        }
      };
    },
  };
}

const hub = createEventHub(subscribe);

/** Follow server events. `fn` gets each message, and "reconnected" after the stream came back from a gap. */
export function useEvents(fn: EventListener): void {
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => hub.add((m) => latest.current(m)), []);
}
