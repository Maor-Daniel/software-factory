import type { FileCatalog } from "@factory/core";
import { describe, expect, it } from "vitest";
import { NO_FILTERS, ancestorsOf, clipPreview, folderContents, isFiltering, kindCounts, matchesFile, parentOf, PREVIEW_CHARS, previewPath, sortFiles, visibleRows } from "../src/entry-files-ui";

const file = (path: string, kind: "text" | "image" | "table" | "json" | "pdf" | "video" = "text", bytes = 10, description = "") => ({ path, name: path.split("/").pop() as string, kind, bytes, mtime: 1, description });
const folder = (path: string, bytes = 0) => ({ path, name: path.split("/").pop() as string, summary: "", kinds: {}, count: 1, bytes });
const catalog: FileCatalog = {
  truncated: false,
  count: 5,
  bytes: 100,
  folders: [folder("docs", 50), folder("docs/old", 5), folder("img", 40)],
  files: [file("docs/old/a.md", "text", 5, "Old notes"), file("docs/spec.md", "text", 30, "The product spec"), file("img/logo.png", "image", 40), file("top.json", "json", 20, "keys: alpha, beta"), file("b.csv", "table", 1, "columns: name, age")],
};
const rowsOf = (open: string[], over = {}) => visibleRows(catalog, new Set(open), { ...NO_FILTERS, ...over }).map((r) => `${r.depth}:${r.type === "folder" ? `${r.folder.path}/${r.open ? "-" : "+"}` : r.file.path}`);

describe("the tree rows", () => {
  it("shows folders closed by default, folders before files, each by name", () => {
    expect(rowsOf([])).toEqual(["0:docs/+", "0:img/+", "0:b.csv", "0:top.json"]);
  });
  it("opens the folders it is told to, to any depth", () => {
    expect(rowsOf(["docs", "docs/old"])).toEqual(["0:docs/-", "1:docs/old/-", "2:docs/old/a.md", "1:docs/spec.md", "0:img/+", "0:b.csv", "0:top.json"]);
  });
  it("sorts by size and by kind", () => {
    expect(rowsOf(["docs"], { sort: "size" })).toEqual(["0:docs/-", "1:docs/old/+", "1:docs/spec.md", "0:img/+", "0:top.json", "0:b.csv"]);
    expect(sortFiles(catalog.files, "size").map((f) => f.path)[0]).toBe("img/logo.png");
    expect(sortFiles(catalog.files, "kind").map((f) => f.kind)).toEqual(["image", "json", "table", "text", "text"]);
  });
});

describe("search and filters", () => {
  it("matches every word in the path or the description, ignoring case", () => {
    expect(matchesFile(catalog.files[1] as never, { query: "PRODUCT spec", kinds: new Set() })).toBe(true);
    expect(matchesFile(catalog.files[1] as never, { query: "product nothing", kinds: new Set() })).toBe(false);
    expect(matchesFile(catalog.files[1] as never, { query: "docs/", kinds: new Set() })).toBe(true);
  });
  it("limits by kind", () => {
    expect(matchesFile(catalog.files[2] as never, { query: "", kinds: new Set(["text"]) })).toBe(false);
    expect(matchesFile(catalog.files[2] as never, { query: "", kinds: new Set(["image", "text"]) })).toBe(true);
  });
  it("turns the tree into a flat list of matches while filtering", () => {
    expect(isFiltering(NO_FILTERS)).toBe(false);
    expect(rowsOf([], { query: "notes" })).toEqual(["0:docs/old/a.md"]);
    expect(rowsOf([], { kinds: new Set(["text"]) })).toEqual(["0:docs/old/a.md", "0:docs/spec.md"]);
    expect(rowsOf([], { query: "zzz" })).toEqual([]);
  });
  it("treats markup in a query as plain text", () => {
    expect(rowsOf([], { query: "<script>" })).toEqual([]);
  });
});

describe("small helpers", () => {
  it("counts kinds, most first", () => {
    expect(kindCounts(catalog.files)).toEqual([
      { kind: "text", count: 2 },
      { kind: "image", count: 1 },
      { kind: "json", count: 1 },
      { kind: "table", count: 1 },
    ]);
  });
  it("finds parents and ancestors", () => {
    expect(parentOf("a/b/c.md")).toBe("a/b");
    expect(parentOf("c.md")).toBe("");
    expect(ancestorsOf("a/b/c.md")).toEqual(["a", "a/b"]);
    expect(ancestorsOf("c.md")).toEqual([]);
  });
  it("lists what a folder holds directly", () => {
    const c = folderContents(catalog, "docs");
    expect(c.folders.map((f) => f.path)).toEqual(["docs/old"]);
    expect(c.files.map((f) => f.path)).toEqual(["docs/spec.md"]);
  });
  it("escapes the path of a preview and clips a long text", () => {
    expect(previewPath("r-1", "a b/c&d.md")).toBe("/api/references/r-1/files?path=a%20b%2Fc%26d.md");
    expect(clipPreview("short")).toEqual({ text: "short", clipped: false });
    const long = clipPreview("x".repeat(PREVIEW_CHARS + 5));
    expect(long.clipped).toBe(true);
    expect(long.text.length).toBe(PREVIEW_CHARS);
  });
});
