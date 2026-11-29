import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { DeckFile, DeckFileKind } from "./types";

const MAX_FILES = 300;
const MAX_DEPTH = 4;
const SKIP = new Set(["node_modules", ".git", "__pycache__"]);
const DRAFT = /^drafts\/deck-v[\d.]+\.html$/;

/** What a file is for, from where it sits and what it is called, so the page can put the right preview in the right place. */
export function kindOf(rel: string): DeckFileKind | null {
  const ext = path.extname(rel).toLowerCase();
  const base = path.basename(rel).toLowerCase();
  if (rel === "final/deck.html") return "deck";
  if (DRAFT.test(rel)) return "draft";
  if (/brand-?book/.test(base) && [".html", ".png", ".pdf"].includes(ext)) return "brand-book";
  if (/(sheet|contact)/.test(base) && [".png", ".jpg", ".jpeg", ".webp"].includes(ext)) return "contact-sheet";
  if ([".png", ".jpg", ".jpeg", ".webp", ".svg"].includes(ext)) return "image";
  if (ext === ".html") return "page";
  return null;
}

/** The files in a deck folder a person can look at, newest first. A bounded walk: the folder is the worker's, so it is not trusted to be small. */
export async function scanDeck(dir: string): Promise<DeckFile[]> {
  const out: DeckFile[] = [];
  const walk = async (rel: string, depth: number): Promise<void> => {
    if (out.length >= MAX_FILES || depth > MAX_DEPTH) return;
    const entries = await readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (SKIP.has(e.name) || e.name.startsWith(".")) continue;
      const next = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(next, depth + 1);
      else if (e.isFile()) {
        const kind = kindOf(next);
        if (kind === null) continue;
        const s = await stat(path.join(dir, next));
        out.push({ path: next, kind, bytes: s.size, modified: s.mtime.toISOString() });
      }
    }
  };
  await walk("", 0);
  return out.sort((a, b) => b.modified.localeCompare(a.modified)).slice(0, MAX_FILES);
}

/** Draft versions in version order: v2.0 before v2.10. */
export function versionsOf(files: DeckFile[]): string[] {
  const num = (p: string) => (/deck-v([\d.]+)\.html$/.exec(p)?.[1] ?? "0").split(".").map(Number);
  return files
    .filter((f) => f.kind === "draft")
    .map((f) => f.path)
    .sort((a, b) => {
      const x = num(a);
      const y = num(b);
      for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
      return 0;
    });
}
