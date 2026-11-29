import { DREAM_TOPICS, NOT_SURE_PHRASE as CORE_NOT_SURE, emptyBrief, emptyCoverage } from "@factory/core";
import { describe, expect, it } from "vitest";
import { BRIEF_FIELDS, NOT_SURE_PHRASE, TOPICS, VERDICT_LABEL, briefIsEmpty, canPromote, coverageSummary, dreamName, linesOf, topicDots, visibleText } from "../src/dreamer-ui";

describe("the page and the core agree", () => {
  it("lists the same topics in the same order, and the same Not sure phrase", () => {
    expect(TOPICS).toEqual([...DREAM_TOPICS]);
    expect(NOT_SURE_PHRASE).toBe(CORE_NOT_SURE);
  });
});

describe("visibleText", () => {
  it("hides a dream block and an ask block, also half written, whichever comes first", () => {
    expect(visibleText("Hello\n\n```dream\n{\"topic\":\"us")).toBe("Hello");
    expect(visibleText("Hello\n```ask\n{\"type\":\"te")).toBe("Hello");
    expect(visibleText('Hello\n```dream\n{"ready":false}\n```\n```ask\n{"type":"text","question":"x"}\n```')).toBe("Hello");
    expect(visibleText("```dream\n{}\n```")).toBe("");
  });

  it("keeps other code blocks and plain text", () => {
    expect(visibleText("No block here")).toBe("No block here");
    expect(visibleText("```json\n{}\n```")).toBe("```json\n{}\n```");
    expect(visibleText("a ```dream in a sentence")).toBe("a ```dream in a sentence");
  });
});

describe("topicDots and coverageSummary", () => {
  it("lists the seven topics in order with their state", () => {
    const coverage = { ...emptyCoverage(), problem: "covered" as const, users: "assumed" as const };
    const dots = topicDots({ coverage });
    expect(dots.map((d) => d.label)).toEqual(["Problem", "Users", "Outcome", "Data", "Where", "Scale", "Constraints"]);
    expect(dots.map((d) => d.state).slice(0, 3)).toEqual(["covered", "assumed", "open"]);
    expect(dots[1]?.title).toMatch(/^Users: assumed, not confirmed\./);
    expect(coverageSummary({ coverage })).toBe("1 of 7 covered, 1 assumed, 5 open");
    expect(coverageSummary({ coverage: emptyCoverage() })).toBe("0 of 7 covered, 7 open");
    expect(coverageSummary({ coverage: Object.fromEntries(DREAM_TOPICS.map((t) => [t, "covered"])) as ReturnType<typeof emptyCoverage> })).toBe("7 of 7 covered");
  });
});

describe("verdicts, promotion and the brief", () => {
  it("names every verdict", () => {
    expect(Object.values(VERDICT_LABEL).every((l) => l !== "")).toBe(true);
    expect(VERDICT_LABEL.unclear).toBe("Unclear");
  });

  it("allows promotion only when ready and not already promoted", () => {
    expect(canPromote({ ready: true, promoted: null })).toBe(true);
    expect(canPromote({ ready: false, promoted: null })).toBe(false);
    expect(canPromote({ ready: true, promoted: { item: "w-1", project: "p", at: "" } })).toBe(false);
  });

  it("edits one field per topic, after the title and the summary", () => {
    expect(BRIEF_FIELDS.map((f) => f.key)).toEqual(["title", "summary", ...DREAM_TOPICS]);
    expect(briefIsEmpty(emptyBrief())).toBe(true);
    expect(briefIsEmpty({ ...emptyBrief(), scale: "200 people" })).toBe(false);
    expect(briefIsEmpty({ ...emptyBrief(), open_questions: ["Which ERP?"] })).toBe(false);
  });

  it("reads one open question per line and drops blank ones", () => {
    expect(linesOf(" a \n\n  \nb\n")).toEqual(["a", "b"]);
  });

  it("names a dream with no title yet", () => {
    expect(dreamName({ title: "" })).toBe("New dream");
    expect(dreamName({ title: "Invoice triage" })).toBe("Invoice triage");
  });
});
