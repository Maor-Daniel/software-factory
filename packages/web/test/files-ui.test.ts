import { describe, expect, it } from "vitest";
import { approvalTitle, baseName, collapseDiff, crumbs, diffSummary, fileFromHash, fileHref, newFilePath, parentOf, wordDiff } from "../src/files-ui";

const join = (parts: { kind: string; text: string }[], keep: "add" | "del") => parts.filter((p) => p.kind === "same" || p.kind === keep).map((p) => p.text).join("");

describe("wordDiff", () => {
  it("marks only the words that changed, and rebuilds both texts from its parts", () => {
    const before = "The quick brown fox jumps over the lazy dog.";
    const after = "The quick red fox leaps over the lazy dog today.";
    const parts = wordDiff(before, after);
    expect(join(parts, "del")).toBe(before);
    expect(join(parts, "add")).toBe(after);
    expect(parts.filter((p) => p.kind === "del").map((p) => p.text.trim())).toEqual(["brown", "jumps", "dog."]);
    expect(parts.filter((p) => p.kind === "add").map((p) => p.text.trim())).toEqual(["red", "leaps", "dog today."]);
    expect(diffSummary(parts)).toEqual({ added: 4, removed: 3 });
  });

  it("is empty for nothing, one same part for no change, and all-added for a new text", () => {
    expect(wordDiff("", "")).toEqual([]);
    expect(wordDiff("same", "same")).toEqual([{ kind: "same", text: "same" }]);
    expect(wordDiff("", "new text")).toEqual([{ kind: "add", text: "new text" }]);
    expect(wordDiff("old", "")).toEqual([{ kind: "del", text: "old" }]);
  });

  it("keeps lines and spacing, and stays fast on a long text with one change", () => {
    const long = Array.from({ length: 20000 }, (_, i) => `word${i}`).join(" ");
    const started = Date.now();
    const parts = wordDiff(long, long.replace("word10000", "changed"));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(diffSummary(parts)).toEqual({ added: 1, removed: 1 });
    const text = "a\n\nb  c";
    expect(join(wordDiff(text, "a\n\nb  d"), "add")).toBe("a\n\nb  d");
  });

  it("falls back to one block removed and one added when both middles are huge and different", () => {
    const a = Array.from({ length: 3000 }, (_, i) => `x${i}`).join(" ");
    const b = Array.from({ length: 3000 }, (_, i) => `y${i}`).join(" ");
    const parts = wordDiff(a, b);
    expect(parts.map((p) => p.kind)).toEqual(["del", "add"]);
  });
});

describe("paths", () => {
  it("splits names, parents and crumbs", () => {
    expect(baseName("a/b/c.md")).toBe("c.md");
    expect(baseName("c.md")).toBe("c.md");
    expect(parentOf("a/b/c.md")).toBe("a/b");
    expect(parentOf("c.md")).toBe("");
    expect(crumbs("a/b/c.md")).toEqual([
      { name: "a", path: "a" },
      { name: "b", path: "a/b" },
      { name: "c.md", path: "a/b/c.md" },
    ]);
    expect(crumbs("")).toEqual([]);
  });

  it("builds a new file's path, and says what is wrong with a name", () => {
    expect(newFilePath("docs", "notes.md")).toEqual({ path: "docs/notes.md" });
    expect(newFilePath("", " /a/b.md ")).toEqual({ path: "a/b.md" });
    expect(newFilePath("docs", "..\\x")).toHaveProperty("problem");
    expect(newFilePath("", "a//b")).toHaveProperty("problem");
    expect(newFilePath("", "  ")).toHaveProperty("problem");
  });

  it("round trips an address with a file in it", () => {
    const href = fileHref("my proj", "docs/a b.md");
    expect(href).toBe("#/w/my%20proj/files?file=docs%2Fa%20b.md");
    expect(fileFromHash(href)).toBe("docs/a b.md");
    expect(fileFromHash("#/w/p/files")).toBeNull();
  });
});

describe("approvalTitle", () => {
  it("speaks plainly, with no tool names", () => {
    expect(approvalTitle({ tool: "Write", path: "docs/idea.md", exists: false })).toBe("Claude wants to create docs/idea.md");
    expect(approvalTitle({ tool: "Write", path: "a.md", exists: true })).toBe("Claude wants to replace a.md with new content");
    expect(approvalTitle({ tool: "Edit", path: "a.md", exists: true })).toBe("Claude wants to change a.md");
    for (const t of ["Write", "Edit"] as const) expect(approvalTitle({ tool: t, path: "x", exists: true })).not.toMatch(/\b(Write|Edit)\b/);
  });
});

describe("collapseDiff", () => {
  const long = (w: string) => Array.from({ length: 300 }, (_, i) => `${w}${i}`).join(" ");
  it("keeps the changes and a little around them, and says where text was left out", () => {
    const before = `${long("a")} old ${long("b")} old2 ${long("c")}`;
    const after = `${long("a")} new ${long("b")} new2 ${long("c")}`;
    const parts = wordDiff(before, after);
    const shown = collapseDiff(parts);
    const text = shown.map((p) => p.text).join("");
    expect(text.length).toBeLessThan(before.length / 2);
    expect(text).toContain("...");
    expect(shown.filter((p) => p.kind !== "same")).toEqual(parts.filter((p) => p.kind !== "same"));
    expect(shown[0]?.text.startsWith("... ")).toBe(true);
    expect(shown.at(-1)?.text.endsWith(" ...")).toBe(true);
  });

  it("leaves a short text, and a text with no change, whole", () => {
    const parts = wordDiff("one two three", "one 2 three");
    expect(collapseDiff(parts)).toEqual(parts);
    const same = wordDiff(long("a"), long("a"));
    expect(collapseDiff(same)).toEqual(same);
  });
});
