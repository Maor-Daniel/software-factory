import type { DocumentCandidate } from "@factory/core";
import { describe, expect, it } from "vitest";
import { isPicked, needsDocuments, pickKey, pickedRows, pickedSummary, pickedTotals, picksOf, toggleEntry, togglePick } from "../src/documents-ui";

const file = (path: string, bytes: number) => ({ path, name: path.split("/").pop() as string, kind: "text" as const, bytes, description: null, score: 0 });
const folder: DocumentCandidate = { ref: "r-aaaa", title: "Research", kind: "other", tags: [], note: "", tree: true, score: 1, reason: "", bytes: 300, fileCount: 2, files: [file("a/one.md", 100), file("two.md", 200)], thumb: false };
const single: DocumentCandidate = { ref: "r-bbbb", title: "Photo", kind: "image", tags: [], note: "", tree: false, score: 0, reason: "", bytes: 50, fileCount: 1, files: [{ ...file("", 50), name: "photo.png", kind: "image" }], thumb: true };

describe("choosing documents", () => {
  it("tells a file apart by its entry and its path", () => {
    expect(pickKey({ ref: "r-aaaa", path: "x" })).not.toBe(pickKey({ ref: "r-aaaa" }));
    expect(picksOf(folder)).toEqual([{ ref: "r-aaaa", path: "a/one.md" }, { ref: "r-aaaa", path: "two.md" }]);
    expect(picksOf(single)).toEqual([{ ref: "r-bbbb" }]);
  });

  it("toggles one file, and a whole entry both ways", () => {
    const one = togglePick([], { ref: "r-aaaa", path: "two.md" });
    expect(isPicked(one, { ref: "r-aaaa", path: "two.md" })).toBe(true);
    expect(togglePick(one, { ref: "r-aaaa", path: "two.md" })).toEqual([]);
    const all = toggleEntry(one, folder);
    expect(all).toHaveLength(2);
    expect(toggleEntry(all, folder)).toEqual([]);
    expect(toggleEntry([{ ref: "r-bbbb" }], folder)).toHaveLength(3);
  });

  it("counts what is chosen and sums its size, and keeps a choice the library no longer offers", () => {
    const picks = [...picksOf(folder), { ref: "r-gone", path: "x.md" }];
    expect(pickedTotals(picks, [folder, single])).toEqual({ count: 3, bytes: 300 });
    expect(pickedRows(picks, [folder]).at(-1)).toEqual({ pick: { ref: "r-gone", path: "x.md" }, title: "r-gone", name: "x.md", bytes: 0 });
  });

  it("says what was chosen in the person's own words", () => {
    expect(pickedSummary([], [])).toMatch(/no documents/);
    const text = pickedSummary([{ ref: "r-aaaa", path: "two.md" }, { ref: "r-bbbb" }], [folder, single]);
    expect(text).toContain("- Research / two.md");
    expect(text).toContain("- Photo / photo.png");
    expect(text).toContain("sources/documents");
  });

  it("nudges only once the worker has started and nothing is chosen", () => {
    expect(needsDocuments({ conversation: null }, "company")).toBe(false);
    expect(needsDocuments({ conversation: "c1" }, "brand")).toBe(true);
    expect(needsDocuments({ conversation: "c1", documents: [{ ref: "r-aaaa" }] }, "brand")).toBe(false);
  });
});
