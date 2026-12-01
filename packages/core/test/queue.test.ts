import { describe, expect, it } from "vitest";
import { coalesced } from "../src/queue";

/** A run that ends when the test says so, and a count of how many are going at once. */
function controlled() {
  const runs: { n: number; end: (value: string) => void; fail: (err: Error) => void }[] = [];
  let going = 0;
  let mostAtOnce = 0;
  const fn = () =>
    new Promise<string>((resolve, reject) => {
      const n = runs.length + 1;
      going++;
      mostAtOnce = Math.max(mostAtOnce, going);
      runs.push({
        n,
        end: (value) => {
          going--;
          resolve(value);
        },
        fail: (err) => {
          going--;
          reject(err);
        },
      });
    });
  return { runs, fn, mostAtOnce: () => mostAtOnce };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("coalesced", () => {
  it("runs at once when nothing is running", async () => {
    const c = controlled();
    const ask = coalesced(c.fn);
    const first = ask();
    expect(c.runs).toHaveLength(1);
    c.runs[0]?.end("one");
    expect(await first).toBe("one");
    const second = ask();
    expect(c.runs).toHaveLength(2);
    c.runs[1]?.end("two");
    expect(await second).toBe("two");
  });

  it("gives every caller that asked while a run was going one shared run that starts after it, and never runs two at once", async () => {
    const c = controlled();
    const ask = coalesced(c.fn);
    const first = ask();
    const b = ask();
    const cc = ask();
    const d = ask();
    expect(c.runs).toHaveLength(1);

    c.runs[0]?.end("one");
    expect(await first).toBe("one");
    await tick();
    expect(c.runs).toHaveLength(2); // the one run the three others share starts now
    c.runs[1]?.end("two");
    expect(await Promise.all([b, cc, d])).toEqual(["two", "two", "two"]);
    expect(c.runs).toHaveLength(2);
    expect(c.mostAtOnce()).toBe(1);
  });

  it("makes a caller that asks while the shared run is going wait for another one, so its result is never from before it asked", async () => {
    const c = controlled();
    const ask = coalesced(c.fn);
    const first = ask();
    const second = ask();
    c.runs[0]?.end("one");
    await first;
    await tick();
    expect(c.runs).toHaveLength(2);
    const late = ask(); // run 2 started before this call
    c.runs[1]?.end("two");
    expect(await second).toBe("two");
    await tick();
    expect(c.runs).toHaveLength(3);
    c.runs[2]?.end("three");
    expect(await late).toBe("three");
  });

  it("tells a caller about the failure of its own run, and not the ones that were waiting for the next", async () => {
    const c = controlled();
    const ask = coalesced(c.fn);
    const first = ask();
    const waiting = ask();
    const failed = first.then(() => "no error", (e: Error) => e.message);
    c.runs[0]?.fail(new Error("first failed"));
    expect(await failed).toBe("first failed");
    await tick();
    c.runs[1]?.end("two");
    expect(await waiting).toBe("two");
  });

  it("tells every caller sharing a run that failed about it, and runs again for the next to ask", async () => {
    const c = controlled();
    const ask = coalesced(c.fn);
    const first = ask();
    const b = ask();
    const cc = ask();
    c.runs[0]?.end("one");
    await first;
    await tick();
    c.runs[1]?.fail(new Error("second failed"));
    const outcome = (p: Promise<string>) => p.then(() => "ok", (e: Error) => e.message);
    expect(await Promise.all([outcome(b), outcome(cc)])).toEqual(["second failed", "second failed"]);
    const again = ask();
    expect(c.runs).toHaveLength(3);
    c.runs[2]?.end("three");
    expect(await again).toBe("three");
  });
});
