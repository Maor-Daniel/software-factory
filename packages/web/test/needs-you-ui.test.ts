import { describe, expect, it } from "vitest";
import { attentionFirst, countNeedsYou, filterNeedsYou, titleWithCount } from "../src/pipeline-ui";

const at = (level?: "action" | "problem", id = "x") => ({ id, attention: level ? { level, kind: "answer", stage: "build", label: "l" } : null }) as never;

describe("needs you", () => {
  it("counts only items whose attention is an action, not problems or quiet items", () => {
    expect(countNeedsYou([])).toBe(0);
    expect(countNeedsYou([at("action"), at("action"), at("problem"), at()])).toBe(2);
  });

  it("puts action first, then problems, keeping the order otherwise", () => {
    const list = [at(undefined, "a"), at("problem", "b"), at("action", "c"), at(undefined, "d"), at("action", "e")] as { id: string }[];
    expect(attentionFirst(list as never).map((i) => (i as unknown as { id: string }).id)).toEqual(["c", "e", "b", "a", "d"]);
  });

  it("filters to action items only when on", () => {
    const list = [at("action"), at("problem"), at()];
    expect(filterNeedsYou(list, true)).toHaveLength(1);
    expect(filterNeedsYou(list, false)).toHaveLength(3);
  });

  it("puts the count in the tab title only when something waits", () => {
    expect(titleWithCount(0)).toBe("Software Factory");
    expect(titleWithCount(2)).toBe("(2) Software Factory");
  });
});
