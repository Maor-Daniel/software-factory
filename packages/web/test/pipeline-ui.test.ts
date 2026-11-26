import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api";
import { isConsentError, waitsForDecision } from "../src/pipeline-ui";

describe("isConsentError", () => {
  it("is true for the answer the server gives when real workers are off", () => {
    expect(isConsentError(new ApiError(409, "Real workers are not enabled.", "missions-not-confirmed"))).toBe(true);
  });

  it("is false for any other answer, whatever its status or text", () => {
    expect(isConsentError(new ApiError(409, "Real workers are not enabled.", "pipeline-invalid"))).toBe(false);
    expect(isConsentError(new ApiError(409, "Real workers are not enabled."))).toBe(false);
    expect(isConsentError(new ApiError(503, "Missions cannot start", "missions-unavailable"))).toBe(false);
    expect(isConsentError(new ApiError(500, "missions-not-confirmed"))).toBe(false);
  });

  it("is false for something that is not an answer from the server", () => {
    expect(isConsentError(new Error("missions-not-confirmed"))).toBe(false);
    expect(isConsentError({ code: "missions-not-confirmed" })).toBe(false);
    expect(isConsentError("missions-not-confirmed")).toBe(false);
    expect(isConsentError(null)).toBe(false);
    expect(isConsentError(undefined)).toBe(false);
  });
});

describe("waitsForDecision", () => {
  it("is true when the worker of a stage has stopped for a person", () => {
    for (const stage of ["plan", "build", "pr_ci", "merge"] as const) expect(waitsForDecision(stage, "needs-human", false)).toBe(true);
  });

  it("is false when the review gate is what is waiting, which has its own screen", () => {
    expect(waitsForDecision("gate", "needs-human", true)).toBe(false);
    expect(waitsForDecision("build", "needs-human", true)).toBe(false);
  });

  it("is false for any other state, and when nothing is current", () => {
    for (const status of ["pending", "awaiting-approval", "running", "done", "failed", undefined] as const) expect(waitsForDecision("plan", status, false), String(status)).toBe(false);
    expect(waitsForDecision(null, "needs-human", false)).toBe(false);
  });

  it("is false for the brief, which has no worker", () => {
    expect(waitsForDecision("brief", "needs-human", false)).toBe(false);
  });
});
