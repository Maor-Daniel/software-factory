import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FactoryHome,
  createItem,
  createUrlReference,
  createWorkspaceEntry,
  makeSnippet,
  normalizeQuery,
  parseWords,
  readSettings,
  recordEvent,
  saveProject,
  searchAll,
  updateSettings,
  writeItemFile,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const ALL = ["projects", "items", "references", "workspace", "skills", "activity"] as const;
const q = (text: string, extra: Record<string, unknown> = {}) => ({ q: text, sources: [...ALL], sort: "relevance" as const, limit: 20, include_bodies: true, ...extra });

async function seeded() {
  const home = await FactoryHome.init(path.join(await tempDir(), "home"));
  await saveProject(home, { name: "billing", remote: "git@x:billing.git" });
  const item = await createItem(home, { project: "billing", title: "Invoice export", idea: "csv download" });
  await writeItemFile(home, item, "plan.md", "Use streaming for the quarterly ledger");
  const ref = await createUrlReference(home, { url: "https://example.com/", title: "Pricing page", tags: "invoice", note: "nice tiers" });
  const entry = await createWorkspaceEntry(home, { title: "Quarterly research", kind: "research", notes: "compare invoice tools" });
  await mkdir(home.resolve("skills", "global", "invoicer"), { recursive: true });
  await writeFile(home.resolve("skills", "global", "invoicer", "SKILL.md"), "---\nname: invoicer\ndescription: makes invoices\n---\nUse when billing\n");
  await recordEvent(home, { type: "invoice.sent", project: "billing" });
  return { home, item, ref, entry };
}

describe("search", () => {
  it("finds each source and ranks a title above a tag above a body", async () => {
    const { home, item, ref, entry } = await seeded();
    const hits = await searchAll(home, q("invoice", { sources: ["items", "references", "workspace", "skills"] }));
    expect(hits.map((h) => `${h.source}:${h.id}`)).toEqual([`skills:global/invoicer`, `items:${item.id}`, `references:${ref.id}`, `workspace:${entry.id}`]);
    expect(hits[1]?.hash).toBe(`#/pipeline?item=${item.id}`);
  });

  it("needs every word, looks in plan text only when asked, and respects the limit", async () => {
    const { home, item } = await seeded();
    expect((await searchAll(home, q("quarterly ledger", { sources: ["items"] }))).map((h) => h.id)).toEqual([item.id]);
    expect(await searchAll(home, q("quarterly ledger", { sources: ["items"], include_bodies: false }))).toEqual([]);
    expect(await searchAll(home, q("invoice nonsense"))).toEqual([]);
    expect(await searchAll(home, q("invoice", { limit: 2 }))).toHaveLength(2);
  });

  it("newest sort orders by time, and activity is a source only when listed", async () => {
    const { home } = await seeded();
    const dated = await searchAll(home, q("invoice", { sort: "newest", sources: ["items", "workspace"] }));
    expect((dated[0]?.ts ?? "") >= (dated[1]?.ts ?? "")).toBe(true);
    expect((await searchAll(home, q("invoice", { sources: ["activity"] })))[0]).toMatchObject({ source: "activity", title: "invoice.sent" });
    expect((await searchAll(home, q("invoice", { sources: ["items"] }))).some((h) => h.source === "activity")).toBe(false);
  });

  it("never returns what is kept in .secret or .local", async () => {
    const { home } = await seeded();
    await writeFile(home.resolve(".secret", "token"), "supersecrettoken");
    await writeFile(home.resolve(".local", "paths.json"), '{"billing":"/supersecrettoken"}');
    expect(await searchAll(home, q("supersecrettoken"))).toEqual([]);
  });

  it("makes snippets as plain text with offsets, and refuses an empty or long query", () => {
    const s = makeSnippet("a <b>bold</b>  claim about Invoices", ["invoice"]);
    expect(s?.text).toBe("a <b>bold</b> claim about Invoices");
    expect(s?.marks.map(([a, b]) => s?.text.slice(a, b))).toEqual(["Invoice"]);
    expect(() => parseWords("   ")).toThrow();
    expect(() => parseWords("x".repeat(201))).toThrow();
    expect(() => normalizeQuery({ q: "a", limit: 51 }, { sources: [], sort: "relevance", limit: 20, include_bodies: true })).toThrow();
  });
});

describe("search settings", () => {
  it("has defaults for an old file, and saves changes without touching the rest", async () => {
    const home = await FactoryHome.init(path.join(await tempDir(), "home"));
    await writeFile(home.resolve("config", "settings.yaml"), "port: 4400\nagents: [claude]\n");
    expect((await readSettings(home)).search).toMatchObject({ sort: "relevance", limit: 20, include_bodies: true });
    expect((await readSettings(home)).search.sources).not.toContain("activity");
    const next = await updateSettings(home, { search: { sources: ["activity"], limit: 5 } });
    expect(next.search).toMatchObject({ sources: ["activity"], limit: 5, sort: "relevance" });
    await expect(updateSettings(home, { search: { limit: 500 } })).rejects.toThrow();
  });
});
