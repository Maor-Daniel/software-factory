import type { OrganizePreview } from "@factory/core";
import { describe, expect, it } from "vitest";
import { canMove, canOrganizeFolder, categoryRows, movedText, previewProblem, previewUrl, undoText } from "../src/organize-ui";

const move = (from: string, to: string) => ({ from, to, category: "Documents" as const, reason: "" });
const preview = (over: Partial<OrganizePreview> = {}): OrganizePreview => ({
  folder: "/f",
  moves: [move("a.pdf", "Documents/a.pdf")],
  counts: { Documents: 1 },
  skipped: [],
  skippedCount: 0,
  warnings: [],
  tooMany: false,
  limit: 5000,
  blocked: null,
  fingerprint: "x",
  recordFolder: ".factory-organize",
  ...over,
});

describe("previewUrl", () => {
  it("encodes the path", () => {
    expect(previewUrl("/a b/c")).toBe("/api/organize/preview?path=%2Fa%20b%2Fc");
  });
});

describe("canOrganizeFolder", () => {
  const at = (over: object) => ({ path: "/Users/me/stuff", home: "/Users/me", parent: "/Users/me", bare: false, ...over });
  it("offers it for an ordinary folder", () => expect(canOrganizeFolder(at({}))).toBe(true));
  it("does not offer it for the home folder, the top of the disk, or a bare repository", () => {
    expect(canOrganizeFolder(at({ path: "/Users/me" }))).toBe(false);
    expect(canOrganizeFolder(at({ path: "/", parent: null }))).toBe(false);
    expect(canOrganizeFolder(at({ bare: true }))).toBe(false);
  });
});

describe("categoryRows", () => {
  it("makes a row per folder, the biggest first, with a few examples and how many more", () => {
    const moves = [
      ...["1", "2", "3", "4", "5"].map((n) => move(`d${n}.pdf`, `Documents/d${n}.pdf`)),
      move("x.png", "Images/x.png"),
      move("sub/y.png", "sub/Images/y.png"),
    ];
    const rows = categoryRows({ moves, counts: {} });
    expect(rows.map((r) => [r.folder, r.count])).toEqual([["Documents", 5], ["Images", 2]]);
    expect(rows[0]).toMatchObject({ examples: ["d1.pdf", "d2.pdf", "d3.pdf"], more: 2 });
    expect(rows[1]?.more).toBe(0);
  });
});

describe("previewProblem and canMove", () => {
  it("has no problem and can move once the person said yes", () => {
    expect(previewProblem(preview())).toBeNull();
    expect(canMove(preview(), false)).toBe(false);
    expect(canMove(preview(), true)).toBe(true);
  });
  it("says why there is nothing to confirm", () => {
    expect(previewProblem(preview({ blocked: "This is your home folder" }))).toBe("This is your home folder");
    expect(previewProblem(preview({ tooMany: true }))).toContain("more than 5000");
    expect(previewProblem(preview({ moves: [] }))).toContain("nothing to move");
    expect(canMove(preview({ moves: [] }), true)).toBe(false);
    expect(canMove(preview({ blocked: "no" }), true)).toBe(false);
    expect(canMove(null, true)).toBe(false);
  });
});

describe("movedText and undoText", () => {
  it("reports what was done, and where it stopped", () => {
    expect(movedText({ moved: 1, total: 1, failure: null })).toBe("Moved 1 file.");
    expect(movedText({ moved: 2, total: 3, failure: null })).toBe("Moved 2 files.");
    expect(movedText({ moved: 1, total: 3, failure: { path: "b.pdf", message: "it is gone" } })).toBe("Moved 1 of 3 files, then stopped at b.pdf: it is gone. What was moved can be put back.");
    expect(undoText({ restored: 2, skipped: [] })).toBe("Put back 2 files.");
    expect(undoText({ restored: 1, skipped: [{ path: "Documents/a.pdf", reason: "It was changed" }] })).toBe("Put back 1 file. 1 file left where it is: Documents/a.pdf (it was changed).");
  });
});
