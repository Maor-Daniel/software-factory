import type { WorkspaceEntry, WorkspaceEntryView } from "@factory/core";
import { describe, expect, it } from "vitest";
import { addRecent, hashParam, parseHash, readRecent, splitSnippet } from "../src/search-ui";
import { DEFAULT_PREFS, filterEntries, loadPrefs, pipelinePrefill, savePrefs } from "../src/workspace-ui";

const entry = (over: Partial<WorkspaceEntry>): WorkspaceEntry => ({ id: "n-00000001", kind: "research", title: "Vector DBs", status: "open", tags: ["ai"], links: { references: [], items: [], projects: [] }, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...over });
const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};
const throwing = { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); } };

describe("workspace filters", () => {
  const list = [entry({}), entry({ id: "n-00000002", kind: "learning", title: "Rust", status: "done", tags: ["lang"], updated_at: "2026-02-01T00:00:00Z" })];
  it("filters by kind, status and every word, and sorts", () => {
    expect(filterEntries(list, "", { ...DEFAULT_PREFS, kind: "learning" }).map((e) => e.id)).toEqual(["n-00000002"]);
    expect(filterEntries(list, "", { ...DEFAULT_PREFS, status: "open" }).map((e) => e.id)).toEqual(["n-00000001"]);
    expect(filterEntries(list, "vector ai", DEFAULT_PREFS).map((e) => e.id)).toEqual(["n-00000001"]);
    expect(filterEntries(list, "", DEFAULT_PREFS).map((e) => e.id)).toEqual(["n-00000002", "n-00000001"]);
    expect(filterEntries(list, "", { ...DEFAULT_PREFS, sort: "title" }).map((e) => e.title)).toEqual(["Rust", "Vector DBs"]);
  });
  it("filters by a linked project", () => {
    const withApp = [entry({ links: { references: [], items: [], projects: ["app"] } }), entry({ id: "n-00000002" })];
    expect(filterEntries(withApp, "", { ...DEFAULT_PREFS, project: "app" }).map((e) => e.id)).toEqual(["n-00000001"]);
  });
  it("counts a notes match only when the preference is on", () => {
    expect(filterEntries(list, "zebra", DEFAULT_PREFS, new Set(["n-00000002"])).map((e) => e.id)).toEqual(["n-00000002"]);
    expect(filterEntries(list, "zebra", { ...DEFAULT_PREFS, inNotes: false }, new Set(["n-00000002"]))).toEqual([]);
  });
});

describe("preferences in the browser", () => {
  it("round trips, and falls back to defaults when storage is missing, throws or holds junk", () => {
    const s = memory();
    savePrefs(s, { kind: "learning", status: "done", project: "app", sort: "title", inNotes: false });
    expect(loadPrefs(s)).toEqual({ kind: "learning", status: "done", project: "app", sort: "title", inNotes: false });
    expect(loadPrefs(null)).toEqual(DEFAULT_PREFS);
    expect(loadPrefs(throwing)).toEqual(DEFAULT_PREFS);
    expect(() => savePrefs(throwing, DEFAULT_PREFS)).not.toThrow();
    s.setItem("factory.workspace.prefs", '{"kind":"bogus","sort":5}');
    expect(loadPrefs(s)).toEqual(DEFAULT_PREFS);
    s.setItem("factory.workspace.prefs", '{"project":"../x"}');
    expect(loadPrefs(s).project).toBe("");
    s.setItem("factory.workspace.prefs", "not json");
    expect(loadPrefs(s)).toEqual(DEFAULT_PREFS);
  });
  it("keeps the last few distinct queries", () => {
    const s = memory();
    for (const q of ["a", "b", "a"]) addRecent(s, q);
    expect(readRecent(s)).toEqual(["a", "b"]);
    expect(addRecent(throwing, "x")).toEqual(["x"]);
    expect(readRecent(null)).toEqual([]);
  });
});

describe("send to pipeline", () => {
  it("starts the new item from the entry, and keeps within what an item accepts", () => {
    const e: WorkspaceEntryView = { ...entry({ links: { references: ["r-1"], items: [], projects: ["app"] } }), notes: "x".repeat(30_000) };
    const p = pipelinePrefill(e);
    expect(p.title).toBe("Vector DBs");
    expect(p.references).toEqual(["r-1"]);
    expect(p.project).toBe("app");
    expect(pipelinePrefill({ ...e, links: { ...e.links, projects: ["a", "b"] } }).project).toBe("");
    expect(p.idea.length).toBe(20_000);
    expect(pipelinePrefill({ ...e, notes: " " }).idea).toBe('From workspace entry "Vector DBs" (Research).');
  });
});

describe("search results", () => {
  it("cuts a snippet at its matches and never treats text as markup", () => {
    expect(splitSnippet({ text: "a <b>x</b> y", marks: [[2, 5]] })).toEqual([{ text: "a ", mark: false }, { text: "<b>", mark: true }, { text: "x</b> y", mark: false }]);
    expect(splitSnippet({ text: "abc", marks: [[2, 9]] })).toEqual([{ text: "abc", mark: false }]);
  });
  it("reads deep link parameters", () => {
    expect(parseHash("#/workspace?open=n-1")).toMatchObject({ page: "#/workspace" });
    expect(hashParam("open", "#/workspace?open=n-1")).toBe("n-1");
    expect(hashParam("q", "#/skills")).toBe("");
  });
});
