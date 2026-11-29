import { describe, expect, it } from "vitest";
import { countNeedsYou, titleWithCount } from "../src/pipeline-ui";

const item = (statuses: string[], stopped = false) => ({
  stopped,
  stages: Object.fromEntries(statuses.map((status, i) => [`s${i}`, { status }])) as never,
});

describe("needs you", () => {
  it("counts items with a stage waiting for a person, and skips stopped and finished ones", () => {
    expect(countNeedsYou([])).toBe(0);
    expect(countNeedsYou([item(["done", "running"]), item(["done", "needs-human"]), item(["awaiting-approval", "pending"]), item(["needs-human"], true), item(["done", "failed"])])).toBe(2);
  });

  it("puts the count in the tab title only when something waits", () => {
    expect(titleWithCount(0)).toBe("Software Factory");
    expect(titleWithCount(2)).toBe("(2) Software Factory");
  });
});
