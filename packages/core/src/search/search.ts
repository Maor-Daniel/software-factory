import { readFile, readdir } from "node:fs/promises";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { readEvents } from "../ledger";
import { listItems, readItemFile } from "../pipeline/items";
import { listProjects } from "../projects";
import { listReferences } from "../references";
import { PROJECT_NAME, SEARCH_SOURCES, type SearchSource } from "../schemas";
import { SKILL_NAME } from "../skills/scope";
import { listEntryWorkers } from "../workers/store";
import { getWorkspaceEntry, listWorkspace } from "../workspace";

export interface SearchQuery {
  q: string;
  sources: SearchSource[];
  sort: "relevance" | "newest";
  limit: number;
  include_bodies: boolean;
}

export interface SearchHit {
  source: SearchSource;
  id: string;
  title: string;
  /** Plain text, never HTML, with the places that matched as [start, end) offsets into it. */
  snippet: { text: string; marks: [number, number][] } | null;
  /** The page's address inside the app, for a result to open. */
  hash: string;
  ts: string;
  score: number;
}

interface Doc {
  source: SearchSource;
  id: string;
  title: string;
  tags: string[];
  body: string;
  ts: string;
  hash: string;
}

/** A body is only ever searched up to this far, so a very large plan cannot make every keystroke slow. */
const MAX_BODY = 64 * 1024;
export const MAX_QUERY = 200;

export function parseWords(q: string): string[] {
  const words = q.toLowerCase().split(/\s+/).filter((w) => w !== "");
  if (words.length === 0 || q.length > MAX_QUERY) throw new FactoryError("search-invalid", `Search for 1 to ${MAX_QUERY} characters`);
  return [...new Set(words)].slice(0, 8);
}

const enc = encodeURIComponent;

// ---- one collector per source. Each reads through the store that owns the data, never a folder on its own. ----------------------

async function collect(home: FactoryHome, source: SearchSource, bodies: boolean): Promise<Doc[]> {
  switch (source) {
    case "projects":
      return (await listProjects(home)).map((p) => ({ source, id: p.name, title: p.name, tags: [p.delivery_mode], body: p.remote, ts: "", hash: `#/projects` }));
    case "items": {
      const out: Doc[] = [];
      for (const i of await listItems(home)) {
        let body = i.idea;
        if (bodies) for (const f of ["brief.md", "plan.md"] as const) body += `\n${((await readItemFile(home, i, f)) ?? "").slice(0, MAX_BODY)}`;
        out.push({ source, id: i.id, title: i.title, tags: [i.project], body, ts: i.created_at, hash: `#/pipeline?item=${enc(i.id)}` });
      }
      return out;
    }
    case "references":
      return (await listReferences(home)).map((r) => ({ source, id: r.id, title: r.title, tags: r.tags, body: `${r.note}\n${r.url ?? ""}\n${r.original_name ?? ""}`, ts: r.captured_at, hash: `#/references?q=${enc(r.title)}` }));
    case "workspace": {
      const out: Doc[] = [];
      for (const e of await listWorkspace(home)) {
        const notes = bodies ? await getWorkspaceEntry(home, e.id).then((x) => x.notes.slice(0, MAX_BODY), () => "") : "";
        // What a worker answered is found through the entry it ran in.
        const answers = bodies ? (await Promise.all((await listEntryWorkers(home, e.id)).map((w) => readFile(home.resolve("workspace", e.id, "workers", w.id, "result.md"), "utf8").catch(() => "")))).join("\n") : "";
        out.push({ source, id: e.id, title: e.title, tags: e.kind ? [...e.tags, e.kind] : e.tags, body: `${notes}\n${answers.slice(0, MAX_BODY)}`, ts: e.updated_at, hash: `#/workspace?open=${enc(e.id)}` });
      }
      return out;
    }
    case "skills":
      return collectSkills(home, bodies);
    case "activity":
      return (await readEvents(home)).map((e, n) => ({ source, id: `${e.ts}-${n}`, title: e.type, tags: [e.project ?? "", e.item ?? ""].filter(Boolean), body: "", ts: e.ts, hash: "#/activity" }));
  }
}

/** Read from the factory's own copies of skills. The inventory is not used because it hashes every skill's whole folder. */
async function collectSkills(home: FactoryHome, bodies: boolean): Promise<Doc[]> {
  const out: Doc[] = [];
  const scopes: { label: string; dir: string[] }[] = [{ label: "global", dir: ["skills", "global"] }];
  for (const p of await listProjects(home)) if (PROJECT_NAME.test(p.name)) scopes.push({ label: p.name, dir: ["skills", "projects", p.name] });
  for (const scope of scopes) {
    let names: string[];
    try {
      names = await readdir(home.resolve(...scope.dir));
    } catch {
      continue;
    }
    for (const name of names.filter((n) => SKILL_NAME.test(n))) {
      let text = "";
      try {
        text = (await readFile(home.resolve(...scope.dir, name, "SKILL.md"), "utf8")).slice(0, MAX_BODY);
      } catch {
        continue;
      }
      out.push({ source: "skills", id: `${scope.label}/${name}`, title: name, tags: [scope.label], body: bodies ? text : (/^description:\s*(.*)$/m.exec(text)?.[1] ?? ""), ts: "", hash: `#/skills?q=${enc(name)}` });
    }
  }
  return out;
}

// ---- ranking -------------------------------------------------------------------------------------------------------------------

const lower = (s: string) => s.toLowerCase();

/** Every word must appear somewhere. A word in the title counts most, then in a tag, then in the body. */
export function scoreDoc(doc: Doc, words: string[]): number {
  const title = lower(doc.title);
  const tags = doc.tags.map(lower);
  const body = lower(doc.body);
  let score = 0;
  for (const w of words) {
    let s = 0;
    if (title.includes(w)) s += title === w ? 130 : title.startsWith(w) ? 110 : 100;
    if (tags.some((t) => t.includes(w))) s += 40;
    if (body.includes(w)) s += 10;
    if (s === 0) return 0;
    score += s;
  }
  return score;
}

const SNIPPET = 140;

/** Plain text around the first match, with the matches as offsets so a page can mark them without ever treating the text as HTML. */
export function makeSnippet(text: string, words: string[]): SearchHit["snippet"] {
  const flat = text.replace(/\s+/g, " ").trim();
  const low = lower(flat);
  const first = Math.min(...words.map((w) => low.indexOf(w)).filter((n) => n >= 0), Number.POSITIVE_INFINITY);
  if (!Number.isFinite(first)) return null;
  const start = Math.max(0, first - 40);
  const out = flat.slice(start, start + SNIPPET);
  const marks: [number, number][] = [];
  const lowOut = lower(out);
  for (const w of words) for (let at = lowOut.indexOf(w); at !== -1; at = lowOut.indexOf(w, at + w.length)) marks.push([at, at + w.length]);
  marks.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const m of marks) {
    const last = merged[merged.length - 1];
    if (last && m[0] <= last[1]) last[1] = Math.max(last[1], m[1]);
    else merged.push([m[0], m[1]]);
  }
  return { text: out, marks: merged };
}

export function normalizeQuery(input: Partial<SearchQuery> & { q: string }, defaults: Omit<SearchQuery, "q">): SearchQuery {
  const sources = (input.sources ?? defaults.sources).filter((s, i, a) => (SEARCH_SOURCES as readonly string[]).includes(s) && a.indexOf(s) === i);
  const limit = input.limit ?? defaults.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new FactoryError("search-invalid", "The limit is 1 to 50");
  return { q: input.q, sources, sort: input.sort ?? defaults.sort, limit, include_bodies: input.include_bodies ?? defaults.include_bodies };
}

export async function searchAll(home: FactoryHome, query: SearchQuery): Promise<SearchHit[]> {
  const words = parseWords(query.q);
  const hits: SearchHit[] = [];
  for (const source of query.sources) {
    // One unreadable source must not take the healthy sources' results down with it.
    const docs = await collect(home, source, query.include_bodies).catch(() => [] as Doc[]);
    for (const doc of docs) {
      const score = scoreDoc(doc, words);
      if (score === 0) continue;
      const inTitle = words.every((w) => lower(doc.title).includes(w));
      hits.push({ source, id: doc.id, title: doc.title, snippet: makeSnippet(inTitle && doc.body === "" ? doc.title : doc.body || doc.title, words), hash: doc.hash, ts: doc.ts, score });
    }
  }
  hits.sort(query.sort === "newest" ? (a, b) => b.ts.localeCompare(a.ts) || b.score - a.score : (a, b) => b.score - a.score || b.ts.localeCompare(a.ts) || a.id.localeCompare(b.id));
  return hits.slice(0, query.limit);
}
