import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FactoryHome } from "../home";
import type { Reference } from "../schemas";
import { describeFile, describeText } from "./describe";
import { referenceFilePath } from "./store";
import { type EntryFile, type EntryFolder, type TreeKind, type WalkedEntry, walkTree } from "./tree";

const MAX_DESCRIPTION = 120;
const README = new Set(["readme.md", "readme.txt", "readme", "index.md"]);
/** How many files are read at once to describe them. */
const CONCURRENCY = 8;
/** How many descriptions are kept between calls. The cache is a cost control: the disk stays the truth. */
const CACHE_MAX = 5000;

/**
 * A description is text from an uploaded file, so it is untrusted. It is cut down to one short line, with nothing that could start a heading,
 * a code fence, a field break or a tag, and the marker of the block it sits in cannot appear in it at all.
 */
export function cleanDescription(text: string, max = MAX_DESCRIPTION): string {
  const one = text
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is being removed
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g, " ")
    .replace(/[<>]/g, (c) => (c === "<" ? "‹" : "›"))
    .replace(/`/g, "'")
    .replace(/\|/g, "/")
    .replace(/\s+/g, " ")
    .replace(/^[#>\-*+=~\s]+/, "")
    .trim();
  return one.length > max ? `${one.slice(0, max - 3).trimEnd()}...` : one;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export interface CatalogFile {
  path: string;
  name: string;
  kind: TreeKind;
  bytes: number;
  /** Last change, in milliseconds since the epoch. */
  mtime: number;
  /** One short line from the file itself, or "" when there is nothing to say. */
  description: string;
}

export interface CatalogFolder {
  path: string;
  name: string;
  /** What the folder is about: its README's first line, or else what it holds. */
  summary: string;
  /** How many files of each kind are in it and under it. */
  kinds: Partial<Record<TreeKind, number>>;
  count: number;
  bytes: number;
}

export interface FileCatalog {
  /** The walk stopped at a limit, so the lists are a floor. */
  truncated: boolean;
  /** Every file, in tree order: folders first, then files, each by name. */
  files: CatalogFile[];
  /** Every folder below the top, in tree order. */
  folders: CatalogFolder[];
  /** The whole entry. */
  count: number;
  bytes: number;
}

/** The kinds in a folder, most files first, as the words "3 text, 1 image". */
export function kindSummary(kinds: Partial<Record<TreeKind, number>>): string {
  return Object.entries(kinds)
    .sort((a, b) => (b[1] as number) - (a[1] as number) || (a[0] < b[0] ? -1 : 1))
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");
}

export function folderKinds(folder: EntryFolder): Partial<Record<TreeKind, number>> {
  const kinds: Partial<Record<TreeKind, number>> = {};
  const add = (f: EntryFolder) => {
    for (const file of f.files) kinds[file.kind] = (kinds[file.kind] ?? 0) + 1;
    for (const sub of f.folders) add(sub);
  };
  add(folder);
  return kinds;
}

// ---- the cache -----------------------------------------------------------------------------------------------------------------

const cache = new Map<string, string>();

const cacheKey = (rootAbs: string, f: EntryFile) => `${rootAbs}\0${f.path}\0${f.mtimeMs}\0${f.bytes}`;

function remember(key: string, value: string): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function describeCached(rootAbs: string, f: EntryFile): Promise<string> {
  const key = cacheKey(rootAbs, f);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const d = await describeFile(path.join(rootAbs, ...f.path.split("/")), f.kind, f.name).catch(() => null);
  const clean = d === null ? "" : cleanDescription(d);
  remember(key, clean);
  return clean;
}

async function folderSummary(rootAbs: string, f: EntryFolder): Promise<string> {
  const readme = f.files.find((x) => README.has(x.name.toLowerCase()));
  if (readme) {
    const text = await readFile(path.join(rootAbs, ...readme.path.split("/")), "utf8").then((t) => t.slice(0, 64 * 1024)).catch(() => "");
    const d = describeText(text);
    if (d) {
      const clean = cleanDescription(d);
      if (clean !== "") return clean;
    }
  }
  return `holds ${kindSummary(folderKinds(f))}`;
}

/** Every file and folder of an already walked entry, described. The descriptions are read with a limit and cached by path, time and size. */
export async function catalogFromWalk(rootAbs: string, walked: WalkedEntry): Promise<FileCatalog> {
  const folders: EntryFolder[] = [];
  const ordered: EntryFile[] = [];
  // Tree order: a folder's sub-folders come before its files, and each folder is walked in full before the next one starts.
  const visit = (f: EntryFolder) => {
    for (const sub of f.folders) {
      folders.push(sub);
      visit(sub);
    }
    ordered.push(...f.files);
  };
  visit(walked.root);
  const descriptions = await mapLimit(ordered, CONCURRENCY, (f) => describeCached(rootAbs, f));
  const files: CatalogFile[] = ordered.map((f, i) => ({ path: f.path, name: f.name, kind: f.kind, bytes: f.bytes, mtime: f.mtimeMs, description: descriptions[i] as string }));
  const summaries = await mapLimit(folders, CONCURRENCY, (f) => folderSummary(rootAbs, f));
  return {
    truncated: walked.truncated,
    files,
    folders: folders.map((f, i) => ({ path: f.path, name: f.name, summary: summaries[i] as string, kinds: folderKinds(f), count: f.count, bytes: f.bytes })),
    count: walked.root.count,
    bytes: walked.root.bytes,
  };
}

/** What a person is shown of a folder entry. The index handed to a worker is rendered from the same catalog, so the two cannot drift. */
export async function buildFileCatalog(home: FactoryHome, ref: Reference): Promise<FileCatalog> {
  const rootAbs = referenceFilePath(home, ref.id);
  return catalogFromWalk(rootAbs, await walkTree(rootAbs));
}
