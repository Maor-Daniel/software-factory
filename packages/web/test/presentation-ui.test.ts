import type { Ask, DeckFile, DeckMeta, DeckState } from "@factory/core";
import { describe, expect, it } from "vitest";
import { answerFor, backupLabel, deckFacts, filePath, lineDiff, optionsOf, previewsFor, stepsFor, visibleText } from "../src/presentation-ui";

const single: Ask = { type: "single", question: "Scene?", options: ["landscape", { label: "city", description: "Dense" }] };
const multi: Ask = { type: "multi", question: "Which slides?", options: ["team", "timeline"] };
const text: Ask = { type: "text", question: "Meeting name?" };
const approve: Ask = { type: "approve", question: "Right?", gate: "brand" };

describe("stepsFor", () => {
  it("marks the stages before the current one as done", () => {
    expect(stepsFor("template").map((s) => s.state)).toEqual(["done", "done", "current", "todo"]);
    expect(stepsFor("company").map((s) => s.state)).toEqual(["current", "todo", "todo", "todo"]);
    expect(stepsFor("content").map((s) => s.label)).toEqual(["Company", "Brand book", "Template", "Content rounds"]);
  });
});

describe("visibleText", () => {
  it("hides an ask block, also half written, and keeps everything before it", () => {
    expect(visibleText("Hello\n\n```ask\n{\"type\":\"te")).toBe("Hello");
    expect(visibleText('Hello\n```ask\n{"type":"text","question":"x"}\n```')).toBe("Hello");
    expect(visibleText("No block here")).toBe("No block here");
    expect(visibleText("```json\n{}\n```")).toBe("```json\n{}\n```");
  });
});

describe("answerFor", () => {
  it("sends a single choice, or the free answer when one is typed", () => {
    expect(answerFor(single, { picked: ["city"], other: "" })).toEqual({ body: { prompt: "city" }, shown: "city" });
    expect(answerFor(single, { picked: [], other: "  harbour " })).toEqual({ body: { prompt: "harbour" }, shown: "harbour" });
    expect(answerFor(single, { picked: [], other: "" })).toBeNull();
  });

  it("joins a multiple choice", () => {
    expect(answerFor(multi, { picked: ["team", "timeline"], other: "" })?.body.prompt).toBe("team, timeline");
    expect(answerFor(multi, { picked: [], other: "" })).toBeNull();
  });

  it("needs a text answer to have words, and keeps Hebrew as it is", () => {
    expect(answerFor(text, { text: "   " })).toBeNull();
    expect(answerFor(text, { text: " פגישת התנעה " })).toEqual({ body: { prompt: "פגישת התנעה" }, shown: "פגישת התנעה" });
  });

  it("records an approval against its gate, and needs words to request changes", () => {
    expect(answerFor(approve, { approve: true })).toEqual({ body: { approve: "brand" }, shown: "Approved" });
    expect(answerFor(approve, { changes: " " })).toBeNull();
    expect(answerFor(approve, { changes: "Darker blue" })).toEqual({ body: { changes: "brand", prompt: "Darker blue" }, shown: "Darker blue" });
    expect(answerFor(approve, { text: "yes" })).toBeNull();
  });

  it("reads options of both shapes", () => {
    expect(optionsOf(single)).toEqual([{ label: "landscape" }, { label: "city", description: "Dense" }]);
    expect(optionsOf(text)).toEqual([]);
  });
});

const file = (path: string, kind: DeckFile["kind"], modified = "2026-01-01T00:00:00Z"): DeckFile => ({ path, kind, bytes: 1, modified });

describe("previewsFor and deckFacts", () => {
  const state: DeckState = {
    stage: "template",
    versions: ["drafts/deck-v2.0.html", "drafts/deck-v2.1.html"],
    files: [file("out/brand-book.pdf", "brand-book"), file("out/brand-book.png", "brand-book"), file("verify/sheet.png", "contact-sheet"), file("final/deck.html", "deck")],
  };

  it("picks the picture of the brand book before the page and the pdf", () => {
    const p = previewsFor(state);
    expect(p.brandBook?.path).toBe("out/brand-book.png");
    expect(p.sheet?.path).toBe("verify/sheet.png");
    expect(p.deck?.path).toBe("final/deck.html");
    expect(previewsFor({ stage: "company", files: [], versions: [] })).toEqual({ deck: null, brandBook: null, sheet: null, versions: [] });
  });

  it("lists what is known about the deck", () => {
    const deck = { company: "Acme", website: "", meeting: "Kickoff", date: "", language: "he", brand_approved: true, template_approved: false } as DeckMeta;
    const facts = Object.fromEntries(deckFacts(deck, state).map((f) => [f.label, f.value]));
    expect(facts).toMatchObject({ Company: "Acme", Website: "Not given", Meeting: "Kickoff", Language: "Hebrew", "Brand book": "Approved", Template: "Not approved yet", Version: "v2.1" });
  });

  it("builds a file address that keeps each part safe", () => {
    expect(filePath("abc", "final/my deck#1.html")).toBe("/api/presentations/abc/files/final/my%20deck%231.html");
  });
});

describe("lineDiff", () => {
  it("shows added and removed lines against the default", () => {
    expect(lineDiff("a\nb\nc", "a\nc\nd")).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "same", text: "c" },
      { kind: "add", text: "d" },
    ]);
    expect(lineDiff("same", "same")).toEqual([{ kind: "same", text: "same" }]);
  });
});

describe("backupLabel", () => {
  it("reads the time from the file name", () => {
    expect(backupLabel("SKILL-20260102T030405123Z.md")).toBe("2026-01-02 03:04:05 UTC");
    expect(backupLabel("odd.md")).toBe("odd.md");
  });
});
