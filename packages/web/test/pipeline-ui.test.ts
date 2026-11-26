import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api";
import { isConsentError } from "../src/pipeline-ui";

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
