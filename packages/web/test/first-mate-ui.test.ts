import type { FirstMateView } from "@factory/core";
import { describe, expect, it } from "vitest";
import { FIRST_MATE_STATE, MAX_MESSAGE, attentionCount, canSendMessage, firstMateLabel, messageStateText } from "../src/first-mate-ui";

const view = (over: Partial<FirstMateView> = {}): FirstMateView => ({ supervision: "first-mate", state: "running", dialog: null, problem: null, messages: [], questions: [], blockers: [], ...over });

describe("firstMateLabel", () => {
  it("is plain while the factory supervises or nothing is known, and says how the first mate is when it supervises", () => {
    expect(firstMateLabel(null)).toBe("First mate");
    expect(firstMateLabel(view({ supervision: "factory", state: "off" }))).toBe("First mate");
    for (const [state, text] of [["off", "off"], ["starting", "starting"], ["needs-you", "needs you"], ["running", "running"]] as const) {
      expect(firstMateLabel(view({ state }))).toBe(`First mate: ${text}`);
    }
  });

  it("has a badge for every state", () => {
    expect(Object.keys(FIRST_MATE_STATE).sort()).toEqual(["needs-you", "off", "running", "starting"]);
    expect(FIRST_MATE_STATE["needs-you"].cls).toContain("warning");
  });
});

describe("canSendMessage", () => {
  it("needs a first mate that supervises, and something to say that is not too long", () => {
    expect(canSendMessage(view(), "hello")).toBe(true);
    expect(canSendMessage(view(), "  hello  ")).toBe(true);
    expect(canSendMessage(view(), "   \n ")).toBe(false);
    expect(canSendMessage(view(), "")).toBe(false);
    expect(canSendMessage(view(), "x".repeat(MAX_MESSAGE))).toBe(true);
    expect(canSendMessage(view(), "x".repeat(MAX_MESSAGE + 1))).toBe(false);
    expect(canSendMessage(view({ supervision: "factory" }), "hello")).toBe(false);
    expect(canSendMessage(null, "hello")).toBe(false);
  });
});

describe("messageStateText and attentionCount", () => {
  it("says what became of a message", () => {
    expect(messageStateText("waiting")).toBe("Waiting to be read");
    expect(messageStateText("read")).toBe("Read, no reply yet");
    expect(messageStateText("replied")).toBe("Replied");
  });

  it("counts the workers' open questions and the first mate's own dialog", () => {
    const question = { task: "w-0a1b2c3d-plan", item: "w-0a1b2c3d", kind: "scout", key: "q1", verb: "needs-decision", summary: "s" };
    expect(attentionCount(null)).toBe(0);
    expect(attentionCount(view())).toBe(0);
    expect(attentionCount(view({ questions: [question, question] }))).toBe(2);
    expect(attentionCount(view({ questions: [question], dialog: { id: "a".repeat(12), text: "t", options: [] } }))).toBe(2);
    expect(attentionCount(view({ dialog: { id: "a".repeat(12), text: "t", options: [] } }))).toBe(1);
  });
});
