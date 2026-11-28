import { describe, expect, it } from "vitest";
import { createEventHub } from "../src/events";

function fake() {
  const calls: { onMessage: (m: { event: string; data: string }) => void; onStatus: (c: boolean) => void; signal: AbortSignal }[] = [];
  return { calls, hub: createEventHub((onMessage, onStatus, signal) => void calls.push({ onMessage, onStatus, signal })) };
}

describe("createEventHub", () => {
  it("opens one stream for many listeners and closes it with the last", () => {
    const { calls, hub } = fake();
    const a = hub.add(() => undefined);
    const b = hub.add(() => undefined);
    expect(calls).toHaveLength(1);
    a();
    expect(calls[0]?.signal.aborted).toBe(false);
    b();
    expect(calls[0]?.signal.aborted).toBe(true);
    hub.add(() => undefined);
    expect(calls).toHaveLength(2);
  });

  it("fans a message out to every listener", () => {
    const { calls, hub } = fake();
    const got: unknown[] = [];
    hub.add((m) => got.push(m));
    hub.add((m) => got.push(m));
    calls[0]?.onMessage({ event: "x", data: "{}" });
    expect(got).toHaveLength(2);
  });

  it("says reconnected after a gap, but not on the first connect", () => {
    const { calls, hub } = fake();
    const got: unknown[] = [];
    hub.add((m) => got.push(m));
    calls[0]?.onStatus(true);
    expect(got).toEqual([]);
    calls[0]?.onStatus(false);
    calls[0]?.onStatus(true);
    expect(got).toEqual(["reconnected"]);
  });
});
