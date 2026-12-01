import type { Ask, BrandState, DeckFile, DeckMeta, DeckState } from "@factory/core";
import { describe, expect, it } from "vitest";
import { EMPTY_DRAFT, centeredScrollLeft, answerFor, applyState, candidatePath, contrastNote, contrastRatio, draftIsEmpty, effectiveRoles, fontLabel, hexProblem, normalizeHex, readableOn, selectionFor, backupLabel, deckFacts, filePath, lineDiff, optionsOf, previewsFor, stepsFor, visibleText, elapsedLabel, workingLine, workingIds, parseDeckMessage, clampSlide, slideChangePrefix, slideLabel, versionLabel } from "../src/presentation-ui";

const single: Ask = { type: "single", question: "Scene?", options: ["landscape", { label: "city", description: "Dense" }] };
const multi: Ask = { type: "multi", question: "Which slides?", options: ["team", "timeline"] };
const text: Ask = { type: "text", question: "Meeting name?" };
const approve: Ask = { type: "approve", question: "Right?", gate: "brand" };

describe("stepsFor", () => {
  it("marks the stages before the current one as done", () => {
    expect(stepsFor("template").map((s) => s.state)).toEqual(["done", "done", "current", "todo", "todo"]);
    expect(stepsFor("company").map((s) => s.state)).toEqual(["current", "todo", "todo", "todo", "todo"]);
    expect(stepsFor("content").map((s) => s.label)).toEqual(["Company", "Brand book", "Template", "Slide plan", "Content rounds"]);
  });
});

describe("centeredScrollLeft", () => {
  // A phone: five steps of 96 px need 480 px, and 344 px are visible, starting 20 px from the left of the screen.
  const row = { left: 20, width: 344, scrollLeft: 0, scrollWidth: 480 };

  it("puts the item in the middle of the visible part", () => {
    expect(centeredScrollLeft(row, { left: 220, width: 96 })).toBe(76);
  });

  it("counts how far the row is scrolled already, because the item's place on the screen moves with it", () => {
    expect(centeredScrollLeft({ ...row, scrollLeft: 50 }, { left: 170, width: 96 })).toBe(76);
  });

  it("stops at the edges, so the last step ends at the right edge and the first at the left", () => {
    expect(centeredScrollLeft(row, { left: 420, width: 96 })).toBe(136);
    expect(centeredScrollLeft(row, { left: 20, width: 96 })).toBe(0);
  });

  it("does not move a row whose items all fit", () => {
    expect(centeredScrollLeft({ left: 0, width: 800, scrollLeft: 0, scrollWidth: 800 }, { left: 700, width: 96 })).toBe(0);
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
    working: null,
    versions: ["drafts/deck-v2.0.html", "drafts/deck-v2.1.html"],
    files: [file("out/brand-book.pdf", "brand-book"), file("out/brand-book.png", "brand-book"), file("verify/sheet.png", "contact-sheet"), file("final/deck.html", "deck")],
  };

  it("picks the picture of the brand book before the page and the pdf", () => {
    const p = previewsFor(state);
    expect(p.brandBook?.path).toBe("out/brand-book.png");
    expect(p.sheet?.path).toBe("verify/sheet.png");
    expect(p.deck?.path).toBe("final/deck.html");
    expect(previewsFor({ stage: "company", files: [], versions: [], working: null })).toEqual({ deck: null, brandBook: null, sheet: null, versions: [] });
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

const BRAND: BrandState = {
  roles: { primary: "#0b6e99", secondary: "#f28c28", accent: null, ink: "#12303f", paper: "#ffffff", muted: "#5d7280" },
  fonts: { heading: { family: "Heebo", hasFile: true }, body: { family: "Arial", hasFile: false } },
  logos: { client: "assets/client-logo.svg", client_on_dark: null, mantis: "assets/mantis-logo.png" },
  hero: null,
  tagline: "Old",
  contrast: 13,
  candidates: { colours: [], logos: [], heroes: [], fonts: [] },
};

describe("brand colours", () => {
  it("normalizes and checks hex colours", () => {
    expect(normalizeHex("#ABC")).toBe("#aabbcc");
    expect(normalizeHex("abc")).toBeNull();
    expect(hexProblem("primary", "blue")).toMatch(/#1a2b3c/);
    expect(hexProblem("primary", "")).toMatch(/needs a colour/);
    expect(hexProblem("accent", "")).toBeNull();
    expect(hexProblem("ink", "#000")).toBeNull();
  });
  it("measures contrast and picks a readable text colour", () => {
    expect(contrastRatio("#000", "#fff")).toBe(21);
    expect(contrastRatio("#000", "nope")).toBeNull();
    expect(readableOn("#ffffff")).toBe("#000000");
    expect(readableOn("#0b1f2a")).toBe("#ffffff");
  });
  it("says whether ink reads on paper, as it would be after Apply", () => {
    expect(contrastNote(BRAND.roles).level).toBe("ok");
    const weak = effectiveRoles(BRAND, { roles: { ink: "#aaaaaa" } });
    expect(contrastNote(weak)).toMatchObject({ level: "warn" });
    expect(contrastNote(weak).text).toMatch(/4\.5:1/);
    // A half-typed colour does not change the sketch: the saved one stays.
    expect(effectiveRoles(BRAND, { roles: { ink: "#12" } }).ink).toBe("#12303f");
    expect(effectiveRoles(BRAND, { roles: { accent: "" } }).accent).toBeNull();
    expect(contrastNote({ ...BRAND.roles, paper: null }).level).toBe("unknown");
  });
});

describe("selectionFor", () => {
  it("sends only what differs from the saved brand", () => {
    expect(selectionFor(BRAND, EMPTY_DRAFT)).toBeNull();
    expect(selectionFor(BRAND, { roles: { primary: "#0B6E99" }, tagline: "Old " })).toBeNull();
    expect(selectionFor(BRAND, { roles: { primary: "#ABC", ink: "#12303f" }, hero: "hero-candidate-1.jpg", fontBody: "fonts/Rubik-700.woff2" })).toEqual({
      roles: { primary: "#aabbcc" },
      hero: "hero-candidate-1.jpg",
      fontBody: "fonts/Rubik-700.woff2",
    });
  });
  it("sends the tagline, the cleared tagline and the cleared accent", () => {
    expect(selectionFor(BRAND, { roles: {}, tagline: " New " })).toEqual({ tagline: "New" });
    expect(selectionFor(BRAND, { roles: {}, tagline: "  " })).toEqual({ tagline: null });
    expect(selectionFor({ ...BRAND, roles: { ...BRAND.roles, accent: "#112233" } }, { roles: { accent: "" } })).toEqual({ roles: { accent: null } });
  });
  it("does not send a role that was emptied or half typed", () => {
    expect(selectionFor(BRAND, { roles: { primary: "", ink: "#12" } })).toBeNull();
  });
  it("sends the logos by candidate id", () => {
    expect(selectionFor(BRAND, { roles: {}, logoClient: "logo-candidates/01-a.svg", logoClientOnDark: "logo-candidates/02-b.png" })).toEqual({ logoClient: "logo-candidates/01-a.svg", logoClientOnDark: "logo-candidates/02-b.png" });
  });
});

describe("applyState", () => {
  it("allows Apply only for a change that is well formed, and low contrast is only a warning", () => {
    expect(applyState(BRAND, EMPTY_DRAFT)).toEqual({ changed: false, problems: [], canApply: false });
    expect(applyState(BRAND, { roles: { primary: "#112233" } }).canApply).toBe(true);
    expect(applyState(BRAND, { roles: { ink: "#eeeeee" } }).canApply).toBe(true);
    const bad = applyState(BRAND, { roles: { primary: "#112233", secondary: "red" } });
    expect(bad).toMatchObject({ changed: true, canApply: false });
    expect(bad.problems).toHaveLength(1);
    expect(applyState(BRAND, { roles: {}, tagline: "Fast \u2014 safe" }).canApply).toBe(false);
  });
  it("knows an untouched draft, also after a choice was put back", () => {
    expect(draftIsEmpty(EMPTY_DRAFT)).toBe(true);
    expect(draftIsEmpty({ roles: {}, hero: undefined })).toBe(true);
    expect(draftIsEmpty({ roles: {}, hero: "hero-candidate-1.jpg" })).toBe(false);
    expect(draftIsEmpty({ roles: { ink: "" } })).toBe(false);
  });
});

describe("brand paths and labels", () => {
  it("builds the address of a candidate and labels a font that has no file", () => {
    expect(candidatePath("abc", "logo-candidates/01 a.svg")).toBe("/api/presentations/abc/brand/candidates/logo-candidates/01%20a.svg");
    expect(fontLabel("Heebo", true)).toBe("Heebo");
    expect(fontLabel("Georgia", false)).toBe("Georgia (no file - fallback)");
    expect(fontLabel(null, false)).toBe("None set");
  });
});

describe("the working indicator", () => {
  it("reads the elapsed time the way a person says it, and never goes negative", () => {
    expect(elapsedLabel(-5000)).toBe("0s");
    expect(elapsedLabel(42_900)).toBe("42s");
    expect(elapsedLabel(185_000)).toBe("3m 05s");
    expect(elapsedLabel(3_720_000)).toBe("1h 02m");
  });

  it("says what the worker is doing, or just that it works", () => {
    const label = (t: string) => (t === "Read" ? "Read a file" : t);
    expect(workingLine(null, label)).toBe("Working");
    expect(workingLine("Read", label)).toBe("Working: read a file");
  });

  it("lists the working decks from the list answer, and none when it is missing", () => {
    expect(workingIds({ a: {}, b: {} })).toEqual(["a", "b"]);
    expect(workingIds(undefined)).toEqual([]);
  });
});

describe("the review frame's messages", () => {
  const msg = { factory: "deck", index: 1, total: 3, grid: false, flat: false };
  it("are taken only in the shape the bridge sends", () => {
    expect(parseDeckMessage(msg)).toEqual({ index: 1, total: 3, grid: false, flat: false });
    for (const bad of [null, "x", 3, {}, { ...msg, factory: "other" }, { ...msg, index: "1" }, { ...msg, total: 1e9 }, { ...msg, index: -1 }, { ...msg, total: 1.5 }]) expect(parseDeckMessage(bad)).toBeNull();
  });
  it("keep the position inside the deck and bound the slide list", () => {
    expect(parseDeckMessage({ ...msg, index: 9 })?.index).toBe(2);
    expect(parseDeckMessage({ ...msg, total: 0, index: 4 })?.index).toBe(0);
    const out = parseDeckMessage({ ...msg, slides: [{ id: "a", title: "T".repeat(500) }, { title: 3 }, null] });
    expect(out?.slides).toEqual([{ id: "a", title: "T".repeat(140) }, { id: "2", title: "" }, { id: "3", title: "" }]);
  });
  it("name slides and versions for the person", () => {
    expect(clampSlide(5, 3)).toBe(2);
    expect(clampSlide(-1, 3)).toBe(0);
    expect(clampSlide(1, 0)).toBe(0);
    expect(slideChangePrefix("pricing")).toBe("On slide pricing: ");
    expect(slideLabel({ id: "pricing", title: "Pricing" }, 3)).toBe("4 - pricing - Pricing");
    expect(slideLabel({ id: "2", title: "" }, 1)).toBe("2");
    expect(versionLabel("drafts/deck-v2.1.html")).toBe("v2.1");
    expect(versionLabel("final/deck.html")).toBe("Final");
  });
});
