import { describe, expect, it } from "vitest";
import { SETUP_STEPS, decisionFor, describeDecision, formatDuration, needsSetup, outcomeInfo, setupOutcome, severity, shortRun, stepStatus } from "../src/gate-ui";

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

describe("setting the gate up", () => {
  type Check = { id: "origin-absolute" | "gate-installed" | "committer-identity" | "trusted-config"; status: "pass" | "warn" | "fail"; detail: string };
  const check = (id: Check["id"], status: Check["status"]): Check => ({ id, status, detail: "x" });
  const readiness = (checks: Check[]) => ({ ready: !checks.some((c) => c.status === "fail"), checks });

  describe("needsSetup", () => {
    it("is true when a check fails, and when the gate is ready but not set up in the clone", () => {
      expect(needsSetup(readiness([check("origin-absolute", "fail"), check("gate-installed", "pass")]))).toBe(true);
      expect(needsSetup(readiness([check("origin-absolute", "pass"), check("gate-installed", "warn")]))).toBe(true);
      expect(needsSetup(readiness([check("gate-installed", "fail")]))).toBe(true);
    });

    it("is false when the gate is ready and set up, even with a warning about something else", () => {
      expect(needsSetup(readiness([check("origin-absolute", "pass"), check("trusted-config", "warn"), check("gate-installed", "pass")]))).toBe(false);
    });

    it("is true when there is no word on whether the gate is set up, which is not a yes", () => {
      expect(needsSetup(readiness([check("origin-absolute", "pass")]))).toBe(true);
    });
  });

  describe("SETUP_STEPS", () => {
    it("says each thing that is done, and that every one is in the factory's own folders", () => {
      expect(SETUP_STEPS).toHaveLength(4);
      expect(SETUP_STEPS.join(" ")).toContain("factory's own folder");
      expect(SETUP_STEPS.join(" ")).toContain("`no-mistakes init`");
      expect(SETUP_STEPS.join(" ")).not.toMatch(/[\u2013\u2014;]/);
    });
  });

  describe("setupOutcome", () => {
    it("says the gate is set up, and what was done", () => {
      const done = setupOutcome({ installed: true, readiness: readiness([check("gate-installed", "pass")]), did: ["Started the daemon"] });
      expect(done).toEqual({ tone: "success", text: "The gate is set up.", steps: ["Started the daemon"], remaining: 0 });
    });

    it("says it was already set up when nothing had to be done", () => {
      const done = setupOutcome({ installed: true, readiness: readiness([check("gate-installed", "pass")]), did: [] });
      expect(done).toMatchObject({ tone: "success", text: "The gate was already set up.", steps: [] });
    });

    it("says what still fails and that only the person can fix it, in the singular and the plural", () => {
      const one = setupOutcome({ installed: false, readiness: readiness([check("committer-identity", "fail"), check("gate-installed", "warn")]), did: ["Cloned it"] });
      expect(one.tone).toBe("warning");
      expect(one.remaining).toBe(1);
      expect(one.text).toBe("The gate is not set up yet. One check still fails, and only you can fix it. Fix what is marked failing below, then set it up again.");
      expect(one.steps).toEqual(["Cloned it"]);

      const two = setupOutcome({ installed: false, readiness: readiness([check("committer-identity", "fail"), check("origin-absolute", "fail")]), did: [] });
      expect(two.remaining).toBe(2);
      expect(two.text).toContain("2 checks still fail, and only you can fix them.");
    });

    it("does not call a gate set up while a check still fails, even if the tool said it was installed", () => {
      const odd = setupOutcome({ installed: true, readiness: readiness([check("origin-absolute", "fail"), check("gate-installed", "pass")]), did: ["Registered it"] });
      expect(odd).toMatchObject({ tone: "warning", remaining: 1, steps: ["Registered it"] });
      expect(odd.text).toContain("One check still fails");
    });

    it("never calls a gate set up when it is not, even with nothing marked failing", () => {
      const odd = setupOutcome({ installed: false, readiness: readiness([check("gate-installed", "warn")]), did: [] });
      expect(odd).toMatchObject({ tone: "warning", text: "The gate is not set up yet.", remaining: 0 });
    });
  });
});
