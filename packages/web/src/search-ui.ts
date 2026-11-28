import type { SearchHit, SearchSource } from "@factory/core";

export const SOURCE_LABEL: Record<SearchSource, string> = {
  projects: "Projects",
  items: "Work items",
  references: "References",
  workspace: "Workspace",
  skills: "Skills",
  activity: "Activity",
};
export const ALL_SOURCES = Object.keys(SOURCE_LABEL) as SearchSource[];

export interface Piece {
  text: string;
  mark: boolean;
}

/** A snippet cut at its match offsets. The pieces are shown as React text, so nothing in a result can ever be read as markup. */
export function splitSnippet(snippet: NonNullable<SearchHit["snippet"]>): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  for (const [a, b] of snippet.marks) {
    if (a < at || b > snippet.text.length) continue;
    if (a > at) out.push({ text: snippet.text.slice(at, a), mark: false });
    out.push({ text: snippet.text.slice(a, b), mark: true });
    at = b;
  }
  if (at < snippet.text.length) out.push({ text: snippet.text.slice(at), mark: false });
  return out;
}

/** "#/workspace?open=n-1" as the page part and its parameters. */
export function parseHash(hash: string): { page: string; params: URLSearchParams } {
  const [page = "", query = ""] = hash.split("?", 2);
  return { page, params: new URLSearchParams(query) };
}

/** One parameter of the address's fragment, read once by a page that wants to start from it. */
export function hashParam(name: string, hash = typeof window === "undefined" ? "" : window.location.hash): string {
  return parseHash(hash).params.get(name) ?? "";
}

// ---- recent queries stay in this browser only ------------------------------------------------------------------------------------

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
const RECENT_KEY = "factory.search.recent";
const MAX_RECENT = 8;

export function readRecent(store: KeyValueStore | null): string[] {
  try {
    const parsed: unknown = JSON.parse(store?.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

export function addRecent(store: KeyValueStore | null, q: string): string[] {
  const next = [q, ...readRecent(store).filter((x) => x !== q)].slice(0, MAX_RECENT);
  try {
    store?.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // A browser that will not store anything just forgets.
  }
  return next;
}

export function browserLocal(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
