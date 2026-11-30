import { describe, expect, it } from "vitest";
import { fileOf, groupFiles, kindOfHeading, moduleOf, parsePlan, planItems, riskLevel, withoutLevel } from "../src/plan-ui";

const WELL_FORMED = `# Plan: add a files browser

## Affected files
- \`packages/core/src/references/catalog.ts\`: new catalog builder
- \`packages/web/src/FilesBrowser.tsx:12\` - the browsing UI
- \`packages/web/src/FolderDialog.tsx\`

## Approach
1. Extract the catalog from the index builder.
   - keep cleanDescription
2. Extend the tree route.
3. Build the browser.

## Risks
- High: untrusted descriptions could be rendered as markup.
- Cost on large entries.

## Testing
- [ ] unit tests for the catalog
- [x] e2e in the browser
`;

describe("parsePlan", () => {
  it("reads files, steps, risks and tests from a well formed plan", () => {
    const p = parsePlan(WELL_FORMED);
    expect(p?.title).toBe("Plan: add a files browser");
    expect(p?.files.map((f) => f.path)).toEqual(["packages/core/src/references/catalog.ts", "packages/web/src/FilesBrowser.tsx", "packages/web/src/FolderDialog.tsx"]);
    expect(p?.files[0]).toMatchObject({ note: "new catalog builder", module: "packages/core" });
    expect(p?.files[1]?.note).toBe("the browsing UI");
    expect(p?.groups).toHaveLength(1);
    expect(p?.groups[0]?.steps.map((s) => s.text)).toEqual(["Extract the catalog from the index builder.", "Extend the tree route.", "Build the browser."]);
    expect(p?.groups[0]?.steps[0]?.details).toEqual(["keep cleanDescription"]);
    expect(p?.risks.map((r) => r.level)).toEqual(["high", null]);
    expect(p?.risks[0]?.text).toBe("untrusted descriptions could be rendered as markup.");
    expect(p?.tests.map((t) => t.text)).toEqual(["unit tests for the catalog", "e2e in the browser"]);
    expect(p?.other).toEqual([]);
  });

  it("is null when nothing can be told apart, so the plan is shown as written", () => {
    expect(parsePlan("")).toBeNull();
    expect(parsePlan("   \n")).toBeNull();
    expect(parsePlan("just a paragraph of prose\n\nand another")).toBeNull();
    expect(parsePlan("## Background\nsome text")).toBeNull();
  });

  it("copes with missing sections and keeps what it does not know", () => {
    const p = parsePlan("## Background\nwhy we do it\n\n## Approach\n- one\n- two\n");
    expect(p?.groups[0]?.steps).toHaveLength(2);
    expect(p?.files).toEqual([]);
    expect(p?.other).toEqual([{ heading: "Background", body: "why we do it" }]);
  });

  it("accepts other wordings of a heading, and a plan in parts", () => {
    expect(kindOfHeading("What exists today (evidence)")).toBe("files");
    expect(kindOfHeading("Open questions")).toBe("risks");
    expect(kindOfHeading("Test plan")).toBe("tests");
    expect(kindOfHeading("Part A: Files browser (PR 1)")).toBe("approach");
    expect(kindOfHeading("Recommendation")).toBe("other");
    const p = parsePlan("## Part A: one\n- a\n## Part B: two\n- b\n");
    expect(p?.groups.map((g) => g.title)).toEqual(["Part A: one", "Part B: two"]);
  });

  it("does not read a heading inside a code fence", () => {
    const p = parsePlan("## Approach\n- run:\n```\n## Risks\n- not a risk\n```\n");
    expect(p?.risks).toEqual([]);
  });

  it("keeps hostile markup as plain text", () => {
    const p = parsePlan("## Approach\n- <img src=x onerror=alert(1)> [click](javascript:alert(1))\n## Affected files\n- `<script>alert(1)</script>`\n");
    expect(p?.groups[0]?.steps[0]?.text).toContain("<img src=x onerror=alert(1)>");
    expect(p?.files[0]?.path).toBe("");
    expect(p?.files[0]?.note).toContain("<script>");
  });
});

describe("pieces of a plan", () => {
  it("makes each paragraph an item when there is no list", () => {
    expect(planItems(["first", "", "second line", "more"]).map((i) => i.text)).toEqual(["first", "second line\nmore"]);
  });
  it("tells a path from a sentence", () => {
    expect(fileOf({ text: "`a/b.ts`: does x", details: [] })).toMatchObject({ path: "a/b.ts", note: "does x", module: "a" });
    expect(fileOf({ text: "README.md", details: [] })).toMatchObject({ path: "README.md", module: "" });
    expect(fileOf({ text: "The whole thing is slow", details: [] }).path).toBe("");
    expect(moduleOf("packages/web/src/x.ts")).toBe("packages/web");
    expect(moduleOf("docs/x.md")).toBe("docs");
  });
  it("finds a risk level", () => {
    expect(riskLevel("**High**: bad")).toBe("high");
    expect(riskLevel("Low risk but annoying")).toBe("low");
    expect(riskLevel("Medium - cost")).toBe("medium");
    expect(riskLevel("Something could go wrong")).toBeNull();
  });
  it("takes a leading level off a risk, and leaves other text alone", () => {
    expect(withoutLevel("High: bad")).toBe("bad");
    expect(withoutLevel("**Medium** - cost")).toBe("cost");
    expect(withoutLevel("Low")).toBe("Low");
    expect(withoutLevel("Highly likely to break")).toBe("Highly likely to break");
  });
  it("groups files by module in the order they appear", () => {
    const g = groupFiles([fileOf({ text: "`b/x.ts`", details: [] }), fileOf({ text: "`a/y.ts`", details: [] }), fileOf({ text: "`b/z.ts`", details: [] })]);
    expect(g.map((x) => [x.module, x.files.length])).toEqual([["b", 2], ["a", 1]]);
  });
});
