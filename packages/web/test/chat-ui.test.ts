import type { WorkspaceChatMessage } from "@factory/core";
import { describe, expect, it } from "vitest";
import { ageLabel, dayLabel, elapsedLabel, isNearBottom, isStoppedNote, newPending, parseDenial, showCounter, threadItems, visiblePending } from "../src/chat-ui";

const msg = (role: WorkspaceChatMessage["role"], text: string, at = ""): WorkspaceChatMessage => ({ role, text, at });
const NOW = new Date(2026, 10, 29, 12, 0, 0);
const iso = (d: Date) => d.toISOString();

describe("isNearBottom", () => {
  it("is true within the threshold and false once the person scrolled up", () => {
    expect(isNearBottom({ scrollTop: 920, scrollHeight: 1000, clientHeight: 100 })).toBe(true);
    expect(isNearBottom({ scrollTop: 800, scrollHeight: 1000, clientHeight: 100 })).toBe(false);
  });
  it("is true when everything fits", () => {
    expect(isNearBottom({ scrollTop: 0, scrollHeight: 100, clientHeight: 100 })).toBe(true);
  });
});

describe("showCounter", () => {
  it("shows only near the limit", () => {
    expect(showCounter(100)).toBe(false);
    expect(showCounter(16_000)).toBe(true);
  });
});

describe("visiblePending", () => {
  it("shows the message until the server has its own copy", () => {
    const before = [msg("user", "hi"), msg("assistant", "hello")];
    const p = newPending(before, "hi");
    expect(visiblePending(before, p)).toBe(p);
    expect(visiblePending([...before, msg("user", "hi")], p)).toBeNull();
  });
  it("does not mistake an older identical message for the echo", () => {
    const p = newPending([msg("user", "ok")], "ok");
    expect(visiblePending([msg("user", "ok"), msg("assistant", "done")], p)).toBe(p);
  });
  it("is null without a pending message", () => {
    expect(visiblePending([], null)).toBeNull();
  });
});

describe("parseDenial", () => {
  const note = "Claude wanted to do something that needs your permission, and a chat here cannot ask for it:\n- Bash: rm -rf x\n- Edit: a.ts\nContinue in Terminal to allow it.";
  it("lists what was refused", () => {
    expect(parseDenial(note)).toEqual({ items: ["Bash: rm -rf x", "Edit: a.ts"] });
  });
  it("ignores other notes", () => {
    expect(parseDenial("Stopped.")).toBeNull();
  });
});

describe("isStoppedNote", () => {
  it("knows both stop notes", () => {
    expect(isStoppedNote("Stopped.")).toBe(true);
    expect(isStoppedNote("Stopped after 10 minutes without an answer.")).toBe(true);
    expect(isStoppedNote("Claude Code reported an error")).toBe(false);
  });
});

describe("time labels", () => {
  it("names today, yesterday and older days", () => {
    expect(dayLabel(iso(new Date(2026, 10, 29, 8)), NOW)).toBe("Today");
    expect(dayLabel(iso(new Date(2026, 10, 28, 23)), NOW)).toBe("Yesterday");
    expect(dayLabel(iso(new Date(2026, 9, 1, 8)), NOW)).not.toMatch(/Today|Yesterday|2026/);
    expect(dayLabel(iso(new Date(2025, 9, 1, 8)), NOW)).toMatch(/2025/);
  });
  it("gives nothing for a missing or broken time", () => {
    expect(dayLabel("", NOW)).toBe("");
    expect(dayLabel("nope", NOW)).toBe("");
    expect(ageLabel("", NOW)).toBe("");
  });
  it("gives a short age", () => {
    expect(ageLabel(iso(new Date(2026, 10, 29, 11, 59, 40)), NOW)).toBe("now");
    expect(ageLabel(iso(new Date(2026, 10, 29, 11, 55)), NOW)).toBe("5m");
    expect(ageLabel(iso(new Date(2026, 10, 29, 9)), NOW)).toBe("3h");
    expect(ageLabel(iso(new Date(2026, 10, 28, 9)), NOW)).toBe("Yesterday");
  });
  it("counts elapsed time and never goes negative", () => {
    expect(elapsedLabel(0, 42_000)).toBe("42s");
    expect(elapsedLabel(0, 185_000)).toBe("3m 05s");
    expect(elapsedLabel(5_000, 1_000)).toBe("0s");
  });
});

describe("threadItems", () => {
  it("puts a day heading before the first message of each day", () => {
    const items = threadItems([msg("user", "a", iso(new Date(2026, 10, 28, 9))), msg("assistant", "b", iso(new Date(2026, 10, 28, 10))), msg("user", "c", iso(new Date(2026, 10, 29, 9)))], NOW);
    expect(items.map((i) => (i.kind === "day" ? i.label : i.message.text))).toEqual(["Yesterday", "a", "b", "Today", "c"]);
  });
  it("adds no heading for messages without a time", () => {
    expect(threadItems([msg("user", "a")], NOW)).toHaveLength(1);
  });
});
