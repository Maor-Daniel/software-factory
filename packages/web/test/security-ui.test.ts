import { describe, expect, it } from "vitest";
import { type SecurityFinding, type SecurityState, chipOf, locationOf, reviewAllNote, reviewNote, sortFindings } from "../src/security-ui";

const f = (severity: SecurityFinding["severity"], file: string, line: number): SecurityFinding => ({ severity, category: "c", file, line, quote: "q", fix: "x", source: "model" });
const review = { verdict: "caution" as const, files_reviewed: ["SKILL.md"], findings: [], coverage_gaps: [], recommendation: "r", reviewed_at: "2026-11-28T00:00:00.000Z", model: "sonnet", hash: "h" };

describe("sortFindings", () => {
  it("puts the worst first, then file order, then line, without changing the input", () => {
    const input = [f("low", "a.md", 1), f("high", "b.md", 9), f("high", "a.md", 20), f("high", "a.md", 3), f("medium", "a.md", 1)];
    expect(sortFindings(input).map((x) => `${x.severity}:${x.file}:${x.line}`)).toEqual(["high:a.md:3", "high:a.md:20", "high:b.md:9", "medium:a.md:1", "low:a.md:1"]);
    expect(input[0]?.severity).toBe("low");
  });
});

describe("locationOf", () => {
  it("gives file and line, or the file alone for a whole-file finding", () => {
    expect(locationOf({ file: "SKILL.md", line: 12 })).toBe("SKILL.md:12");
    expect(locationOf({ file: "SKILL.md", line: 0 })).toBe("SKILL.md");
  });
});

describe("chipOf and reviewNote", () => {
  it("shows nothing before a review, the verdict after it, and out of date once the text changed", () => {
    expect(chipOf(null)).toBeNull();
    expect(chipOf({ review: null, stale: false })).toBeNull();
    expect(chipOf({ review, stale: false })?.text).toBe("Caution");
    expect(chipOf({ review, stale: true })?.text).toBe("Review out of date");
  });

  it("says what state the review is in", () => {
    expect(reviewNote({ review: null, stale: false })).toBe("Not reviewed yet.");
    const stale: SecurityState = { review, stale: true };
    expect(reviewNote(stale)).toContain("review it again");
    expect(reviewNote({ review, stale: false })).toContain("sonnet");
  });
});

describe("reviewAllNote", () => {
  it("counts each outcome and the skills that could not be reviewed", () => {
    const entry = (verdict: "safe" | "unsafe" | null) => ({ scope: { kind: "global" as const }, name: "n", state: verdict ? { review: { ...review, verdict }, stale: false } : null, error: verdict ? null : "no SKILL.md" });
    expect(reviewAllNote([entry("safe"), entry("safe"), entry("unsafe"), entry(null)])).toBe("Reviewed 4 skills: 2 no findings, 0 caution, 1 unsafe, 1 could not be reviewed.");
    expect(reviewAllNote([entry("safe")], "agents")).toBe("Reviewed 1 agents: 1 no findings, 0 caution, 0 unsafe.");
  });
});
