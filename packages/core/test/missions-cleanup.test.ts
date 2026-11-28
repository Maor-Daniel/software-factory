import { describe, expect, it } from "vitest";
import { FactoryError, WorkerCleaner } from "../src";

const refused = (why: string) => new FactoryError("mission-failed", `fm-teardown.sh failed: ${why}`);

function setup(opts: { retryAfterMs?: number } = {}) {
  const calls: string[] = [];
  const state = { teardownError: null as Error | null, attestError: null as Error | null, now: 1_000_000, hold: null as Promise<void> | null };
  const cleaner = new WorkerCleaner({
    scripts: {
      attestNoCaptainCalls: async (task) => {
        calls.push(`attest ${task}`);
        if (state.attestError) throw state.attestError;
      },
      // The real one takes a second flag. The cleaner must never give it one, so the stand-in records whatever it is given.
      teardown: (async (task: string, ...rest: unknown[]) => {
        calls.push(`start ${task}${rest.length > 0 ? ` ${JSON.stringify(rest)}` : ""}`);
        await state.hold;
        calls.push(`end ${task}`);
        if (state.teardownError) throw state.teardownError;
      }) as never,
    },
    retryAfterMs: opts.retryAfterMs ?? 600_000,
    now: () => state.now,
  });
  return { cleaner, calls, state };
}

describe("tearing down finished workers", () => {
  it("says a scout has no open question and then tears it down, and tears a build down without that", async () => {
    const { cleaner, calls } = setup();
    expect(await cleaner.tidy("w-aaaaaaaa-plan", "plan-saved")).toEqual({ outcome: "done" });
    expect(await cleaner.tidy("w-aaaaaaaa-build", "merged")).toEqual({ outcome: "done" });
    expect(calls).toEqual(["attest w-aaaaaaaa-plan", "start w-aaaaaaaa-plan", "end w-aaaaaaaa-plan", "start w-aaaaaaaa-build", "end w-aaaaaaaa-build"]);
  });

  it("never forces a teardown, and keeps what firstmate refused, with its reason", async () => {
    const { cleaner, calls, state } = setup();
    state.teardownError = refused("unpushed commits: abc123 Push the branch, land its PR, or get the captain's explicit OK to discard, then --force.");
    const result = await cleaner.tidy("w-bbbbbbbb-build", "merged");
    expect(result).toEqual({ outcome: "held", why: expect.stringContaining("unpushed commits"), repeated: false });
    expect(calls.every((c) => !c.includes("force") && !c.includes("[true]"))).toBe(true);
    expect(calls.filter((c) => c.startsWith("start"))).toEqual(["start w-bbbbbbbb-build"]);
  });

  it("does not tear a scout down when firstmate will not say it has no open question", async () => {
    const { cleaner, calls, state } = setup();
    state.attestError = new FactoryError("mission-failed", "fm-captain-hold.sh failed: origin still has an open keyed status decision");
    const result = await cleaner.tidy("w-cccccccc-plan", "plan-saved");
    expect(result).toMatchObject({ outcome: "held", why: expect.stringContaining("open keyed status decision") });
    expect(calls).toEqual(["attest w-cccccccc-plan"]);
  });

  it("leaves a held worker alone for a while, then tries again, and only calls it news when the reason changed", async () => {
    const { cleaner, calls, state } = setup({ retryAfterMs: 600_000 });
    state.teardownError = refused("one thing");
    expect(await cleaner.tidy("w-dddddddd-build", "merged")).toMatchObject({ outcome: "held", repeated: false });

    state.now += 599_000; // not yet
    expect(await cleaner.tidy("w-dddddddd-build", "merged")).toBeNull();
    expect(calls.filter((c) => c.startsWith("start"))).toHaveLength(1);

    state.now += 2_000; // the same reason again is not worth saying twice
    expect(await cleaner.tidy("w-dddddddd-build", "merged")).toMatchObject({ outcome: "held", repeated: true });

    state.now += 700_000; // a different reason is
    state.teardownError = refused("another thing");
    expect(await cleaner.tidy("w-dddddddd-build", "merged")).toMatchObject({ outcome: "held", repeated: false, why: expect.stringContaining("another thing") });

    state.now += 700_000; // and once it goes through it is forgotten
    state.teardownError = null;
    expect(await cleaner.tidy("w-dddddddd-build", "merged")).toEqual({ outcome: "done" });
    expect(await cleaner.tidy("w-dddddddd-build", "merged")).toEqual({ outcome: "done" });
  });

  it("runs one teardown at a time, because they share the pool", async () => {
    const { cleaner, calls, state } = setup();
    let release = () => {};
    state.hold = new Promise<void>((r) => (release = r));
    const first = cleaner.tidy("w-eeeeeeee-build", "merged");
    const second = cleaner.tidy("w-ffffffff-build", "merged");
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toEqual(["start w-eeeeeeee-build"]); // the second has not started
    release();
    await Promise.all([first, second]);
    expect(calls).toEqual(["start w-eeeeeeee-build", "end w-eeeeeeee-build", "start w-ffffffff-build", "end w-ffffffff-build"]);
  });
});
