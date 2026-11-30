import type { ChatEvent } from "@factory/core";
import { describe, expect, it } from "vitest";
import { EMPTY_VIEW, applyEvent, costText, endTurn, fromStored, limitText, matchSkills, resumeTurn, nearBottom, slashQuery, startTurn, toolChoicesFor, toolLabel, waitingCount, withPending } from "../src/factory-chat-ui";

const fold = (events: ChatEvent[], from = startTurn(EMPTY_VIEW, "hi")) => events.reduce(applyEvent, from);

describe("chat view", () => {
  it("shows the question and an empty answer at once", () => {
    const v = startTurn(EMPTY_VIEW, "hi");
    expect(v.busy).toBe(true);
    expect(v.messages.map((m) => [m.role, m.text, m.streaming])).toEqual([
      ["user", "hi", false],
      ["assistant", "", true],
    ]);
  });

  it("folds a whole answer: conversation, words, a tool, cost", () => {
    const v = fold([
      { type: "session", conversation: "c1", session_id: "s" },
      { type: "status", status: "requesting" },
      { type: "tool", id: "t", name: "Read", status: "running" },
      { type: "tool", id: "t", name: "Read", status: "done" },
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "done", cost_usd: 0.123, input_tokens: 1, output_tokens: 2, stop_reason: "end_turn" },
    ]);
    expect(v).toMatchObject({ conversation: "c1", busy: false, status: null, cost_usd: 0.123 });
    const answer = v.messages.at(-1)!;
    expect(answer).toMatchObject({ text: "Hello", streaming: false, error: null });
    expect(answer.tools).toEqual([{ id: "t", name: "Read", status: "done" }]);
  });

  it("clears the status when the first word arrives", () => {
    const v = fold([
      { type: "status", status: "requesting" },
      { type: "text", text: "a" },
    ]);
    expect(v.status).toBeNull();
  });

  it("puts an error under what was said, and stops being busy", () => {
    const v = fold([
      { type: "text", text: "Partial" },
      { type: "error", code: "chat-failed", message: "Usage limit reached" },
    ]);
    expect(v.busy).toBe(false);
    expect(v.messages.at(-1)).toMatchObject({ text: "Partial", error: "Usage limit reached", streaming: false });
  });

  it("keeps a limit warning only while it is not simply fine", () => {
    const warn = fold([{ type: "limit", status: "allowed_warning", kind: "five_hour", resets_at: 1_795_707_000 }]);
    expect(warn.limit).toContain("5 hour window");
    expect(applyEvent(warn, { type: "limit", status: "allowed", kind: "five_hour", resets_at: null }).limit).toBeNull();
  });

  it("ends a turn that stopped with no word from the server, without hiding an error it had", () => {
    expect(endTurn(startTurn(EMPTY_VIEW, "x"), "Lost").messages.at(-1)).toMatchObject({ error: "Lost", streaming: false });
    expect(endTurn(startTurn(EMPTY_VIEW, "x"), null)).toMatchObject({ busy: false });
    const had = fold([{ type: "error", code: "chat-failed", message: "first" }]);
    expect(endTurn(had, "second").messages.at(-1)?.error).toBe("first");
  });

  it("reads a stored conversation back", () => {
    const v = fromStored("c9", [
      { role: "user", text: "q", at: "t" },
      { role: "assistant", text: "a", at: "t" },
    ]);
    expect(v.conversation).toBe("c9");
    expect(v.messages.map((m) => m.text)).toEqual(["q", "a"]);
    expect(new Set(v.messages.map((m) => m.key)).size).toBe(2);
  });

  it("ignores events that arrive with no answer to put them in", () => {
    expect(applyEvent(EMPTY_VIEW, { type: "text", text: "stray" }).messages).toEqual([]);
  });
});

describe("helpers", () => {
  it("labels tools in words, and passes an unknown one through", () => {
    expect(toolLabel("WebSearch")).toBe("Searched the web");
    expect(toolLabel("Mystery")).toBe("Mystery");
  });
  it("says what an answer used", () => {
    expect(costText(null)).toBeNull();
    expect(costText(0.004)).toBe("under 0.01 USD");
    expect(costText(0.126)).toBe("0.13 USD");
  });
  it("tells when to keep following the text", () => {
    expect(nearBottom({ scrollTop: 920, scrollHeight: 1500, clientHeight: 500 })).toBe(true);
    expect(nearBottom({ scrollTop: 100, scrollHeight: 1500, clientHeight: 500 })).toBe(false);
  });
  it("words a limit", () => {
    expect(limitText({ type: "limit", status: "rejected", kind: "seven_day", resets_at: null })).toBe("Claude is rejected for the seven day limit.");
  });
});

describe("skills in the chat box", () => {
  const skills = [
    { name: "review", description: "Reviews a diff", scope: "project" as const },
    { name: "summarise", description: "Summarises text for review", scope: "global" as const },
    { name: "deploy", description: "Ships it", scope: "global" as const },
  ];

  it("asks for a skill only while a slash and a name are all that is typed", () => {
    expect(slashQuery("/")).toBe("");
    expect(slashQuery("/rev")).toBe("rev");
    expect(slashQuery("/rev now")).toBeNull();
    expect(slashQuery("hello /rev")).toBeNull();
  });

  it("ranks names that start with the query, then names, then descriptions", () => {
    expect(matchSkills(skills, "").map((s) => s.name)).toEqual(["review", "summarise", "deploy"]);
    expect(matchSkills(skills, "rev").map((s) => s.name)).toEqual(["review", "summarise"]);
    expect(matchSkills(skills, "zzz")).toEqual([]);
  });

  it("shows the skill on the message that used it, live and from disk", () => {
    expect(startTurn(EMPTY_VIEW, "hi", "review").messages[0]?.skill).toBe("review");
    expect(startTurn(EMPTY_VIEW, "hi").messages[0]?.skill).toBeNull();
    const v = fromStored("c", [
      { role: "user", text: "q", at: "t", skill: "review" },
      { role: "user", text: "old", at: "t" },
    ]);
    expect(v.messages.map((m) => m.skill)).toEqual(["review", null]);
  });
});

describe("resumeTurn", () => {
  it("shows an empty answer that fills from the first event, once", () => {
    const stored = fromStored("c", [{ role: "user", text: "go", at: "t" }]);
    const resumed = resumeTurn(stored);
    expect(resumed).toMatchObject({ busy: true });
    expect(resumed.messages.at(-1)).toMatchObject({ role: "assistant", text: "", streaming: true });
    expect(resumeTurn(resumed).messages).toHaveLength(resumed.messages.length);
    expect(applyEvent(resumed, { type: "text", text: "Hi" }).messages.at(-1)).toMatchObject({ text: "Hi" });
  });
});

describe("changes Claude asks to make", () => {
  const approval = { id: "t1", conversation: "c1", tool: "Write" as const, path: "docs/idea.md", exists: false, before: null, after: "# Idea", at: "now" };

  it("puts a card in the answer, once, and resolves it with how it ended", () => {
    const waiting = fold([{ type: "approval", approval }, { type: "approval", approval }]);
    const answer = waiting.messages.at(-1)!;
    expect(answer.approvals).toHaveLength(1);
    expect(answer.approvals[0]).toMatchObject({ id: "t1", path: "docs/idea.md", outcome: null });
    expect(waitingCount(waiting)).toBe(1);
    const saved = fold([{ type: "approval_resolved", id: "t1", path: "docs/idea.md", outcome: "saved", change: "ch1", action: "created" }], waiting);
    expect(saved.messages.at(-1)!.approvals[0]).toMatchObject({ outcome: "saved", change: "ch1", action: "created" });
    expect(waitingCount(saved)).toBe(0);
  });

  it("rebuilds waiting cards from the server's list, without doubling the ones the stream replayed", () => {
    const resumed = withPending(resumeTurn(fromStored("c1", [{ role: "user", text: "hi", at: "x" }])), [approval]);
    expect(resumed.messages.at(-1)!.approvals).toHaveLength(1);
    const replayed = fold([{ type: "approval", approval }], resumed);
    expect(replayed.messages.at(-1)!.approvals).toHaveLength(1);
  });

  it("leaves nothing waiting when the turn ends, however it ends", () => {
    for (const end of [
      (v: typeof EMPTY_VIEW) => applyEvent(v, { type: "done", cost_usd: null, input_tokens: null, output_tokens: null, stop_reason: null }),
      (v: typeof EMPTY_VIEW) => applyEvent(v, { type: "error", code: "chat-failed", message: "no" }),
      (v: typeof EMPTY_VIEW) => endTurn(v, null),
    ]) {
      const v = end(fold([{ type: "approval", approval }]));
      expect(v.messages.at(-1)!.approvals[0]).toMatchObject({ outcome: "expired" });
    }
  });

  it("remembers attached files and outcomes from stored messages", () => {
    const v = fromStored("c1", [
      { role: "user", text: "look", at: "x", files: ["a.md"] },
      { role: "assistant", text: "done", at: "y", changes: [{ id: "t1", path: "b.md", outcome: "saved", change: "ch", action: "edited" }] },
    ]);
    expect(v.messages[0]!.files).toEqual(["a.md"]);
    expect(v.messages[1]!.approvals[0]).toMatchObject({ path: "b.md", outcome: "saved", change: "ch", view: null });
    expect(startTurn(EMPTY_VIEW, "x", null, ["a.md"]).messages[0]!.files).toEqual(["a.md"]);
  });

  it("offers changing files only inside a project", () => {
    expect(toolChoicesFor(true).map((t) => t.id)).toEqual(["read-only", "ask-edit", "none"]);
    expect(toolChoicesFor(false).map((t) => t.id)).toEqual(["read-only", "none"]);
  });
});
