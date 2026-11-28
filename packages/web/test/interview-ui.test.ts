import { describe, expect, it } from "vitest";
import { EMPTY_BRIEF } from "../../core/src/interview/schema";
import { answerBody, briefPatch, canAnswer, chipsFor, formatKiB, openQuestions, readinessLine, togglePick, toList } from "../src/interview-ui";

describe("interview ui", () => {
  it("adds You decide and Skip to a question's own chips, once", () => {
    expect(chipsFor({ options: ["A", "You decide", "B"] })).toEqual(["A", "B", "You decide", "Skip"]);
    expect(chipsFor({ options: [] })).toEqual(["You decide", "Skip"]);
  });

  it("toggles picks, and lets You decide stand alone", () => {
    expect(togglePick(["A"], "B")).toEqual(["A", "B"]);
    expect(togglePick(["A", "B"], "A")).toEqual(["B"]);
    expect(togglePick(["A", "B"], "Skip")).toEqual(["Skip"]);
    expect(togglePick(["You decide"], "A")).toEqual(["A"]);
  });

  it("answers with chips, text or both, and not while it is busy", () => {
    expect(canAnswer([], "  ", false)).toBe(false);
    expect(canAnswer(["A"], "", false)).toBe(true);
    expect(canAnswer([], "hi", true)).toBe(false);
    expect(canAnswer([], "x".repeat(4001), false)).toBe(false);
    expect(answerBody(["A"], " hi ")).toEqual({ picks: ["A"], text: "hi" });
  });

  it("shows the open questions only when it is the person's turn", () => {
    const q = [{ id: "q", text: "?", why: "", options: [] }];
    const msg = (role: "user" | "assistant", questions = q) => ({ id: "m", role, text: "t", questions, at: "" });
    expect(openQuestions({ status: "idle", messages: [msg("assistant")] })).toHaveLength(1);
    expect(openQuestions({ status: "thinking", messages: [msg("assistant")] })).toEqual([]);
    expect(openQuestions({ status: "idle", messages: [msg("user", [])] })).toEqual([]);
  });

  it("says what the brief still lacks", () => {
    const none = { purpose: false, audience: true, message: false, outline: false, sources: false, ready: false };
    expect(readinessLine(none)).toBe("Still missing: purpose, key message, outline.");
    expect(readinessLine({ ...none, purpose: true, message: true, outline: true, ready: true })).toMatch(/No sources/);
  });

  it("makes a patch only for a field that changed", () => {
    const brief = { ...EMPTY_BRIEF, purpose: "A", do_not_show: ["x"] };
    expect(briefPatch(brief, "purpose", " A ")).toBeNull();
    expect(briefPatch(brief, "purpose", "B")).toEqual({ purpose: "B" });
    expect(briefPatch(brief, "do_not_show", "x\n")).toBeNull();
    expect(briefPatch(brief, "do_not_show", "x\ny\n\n")).toEqual({ do_not_show: ["x", "y"] });
    expect(toList(" a \n\n b")).toEqual(["a", "b"]);
    expect(formatKiB(2048)).toBe("2 KiB");
  });
});

describe("isStopped", () => {
  it("tells a stop from a failure", async () => {
    const { isStopped } = await import("../src/interview-ui");
    expect(isStopped({ status: "failed", error: "Stopped. Your answer is kept, and you can retry" })).toBe(true);
    expect(isStopped({ status: "failed", error: "Claude Code took too long" })).toBe(false);
    expect(isStopped({ status: "idle", error: null })).toBe(false);
  });
});
