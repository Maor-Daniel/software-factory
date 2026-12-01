import type { Context } from "hono";
import { streamSSE } from "hono/streaming";

const HEARTBEAT_MS = 15_000;

/** Streams a view of a running turn. Leaving only stops the view, and a comment goes out now and then so a quiet stretch does not look like a dead connection. */
export function viewTurn<E extends { type: string }>(c: Context, events: AsyncIterable<E> & { close(): void }): Response {
  return streamSSE(c, async (stream) => {
    stream.onAbort(() => events.close());
    const beat = setInterval(() => void stream.write(": keep-alive\n\n").catch(() => events.close()), HEARTBEAT_MS);
    try {
      for await (const event of events) {
        if (stream.aborted) break;
        await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
      }
    } finally {
      clearInterval(beat);
      events.close();
    }
  });
}
