import { describe, expect, it } from "vitest";
import { decisionFor, describeDecision, formatDuration, outcomeInfo, severity, shortRun, stepStatus } from "../src/gate-ui";

describe("gate display helpers", () => {
  it("styles every status the tool was seen to use, and shows an unknown one as written", () => {
    for (const s of ["pending", "running", "fixing", "awaiting_approval", "fix_review", "completed", "failed", "skipped"]) {
      expect(stepStatus(s).text, s).not.toContain("_");
    }
    expect(stepStatus("awaiting_approval")).toMatchObject({ text: "Needs you" });
    expect(stepStatus("a_new_state")).toEqual({ text: "a new state", cls: "badge-ghost" });
    expect(severity("error").cls).toContain("badge-error");
    expect(severity("odd")).toEqual({ text: "odd", cls: "badge-ghost" });
  });

  it("explains that passed-with-skips is missing PR and CI evidence, not a full pass", () => {
    expect(outcomeInfo(null)).toBeNull();
    expect(outcomeInfo("passed-with-skips")?.hint).toContain("no PR or CI evidence");
    expect(outcomeInfo("passed-with-skips")?.cls).toContain("warning");
    expect(outcomeInfo("checks-passed")?.cls).toContain("success");
    expect(outcomeInfo("brand-new")).toMatchObject({ text: "brand new", hint: null });
  });

  it("formats durations and run ids compactly", () => {
    expect(formatDuration(0)).toBe("under 1s");
    expect(formatDuration(16399)).toBe("16s");
    expect(formatDuration(63000)).toBe("1m 3s");
    expect(formatDuration(Number.NaN)).toBe("under 1s");
    expect(shortRun("01M8926RWTKKZYSHX4XNC4BHDD")).toBe("…XNC4BHDD");
    expect(shortRun("abc")).toBe("abc");
  });
});

describe("decisionFor", () => {
  const findings = [{ id: "a" }, { id: "b" }];

  it("waits until every finding has a choice", () => {
    expect(decisionFor([], {})).toBeNull();
    expect(decisionFor(findings, {})).toBeNull();
    expect(decisionFor(findings, { a: "fix" })).toBeNull();
  });

  it("names what to fix and what to decline", () => {
    expect(decisionFor(findings, { a: "fix", b: "decline" })).toEqual({ action: "fix", findings: ["a"], ignore: ["b"] });
    expect(decisionFor(findings, { a: "fix", b: "fix" })).toEqual({ action: "fix", findings: ["a", "b"], ignore: [] });
  });

  it("turns declining everything into an approval, because a fix of nothing is not a thing the tool accepts", () => {
    expect(decisionFor(findings, { a: "decline", b: "decline" })).toEqual({ action: "approve" });
  });

  it("describes a decision for its button", () => {
    expect(describeDecision({ action: "approve" })).toBe("Decline all findings and continue");
    expect(describeDecision({ action: "fix", findings: ["a"], ignore: [] })).toBe("Fix 1 finding");
    expect(describeDecision({ action: "fix", findings: ["a", "b"], ignore: ["c"] })).toBe("Fix 2 findings, decline 1");
    expect(describeDecision({ action: "complete-coverage" })).toBe("Review the remaining files");
  });
});
