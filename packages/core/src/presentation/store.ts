import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import { type DeckMeta, DeckMetaSchema, type NewDeckInput, NewDeckSchema } from "./types";

/**
 * Decks live in the factory's machine-local area, never in a project checkout: a deck holds a client's brand and meeting content.
 * Each deck is a project folder for the skill (`projects/<slug>/`) and a small record (`meta/<id>.json`).
 */
const ROOT = [".local", "presentations"] as const;

export const deckDir = (home: FactoryHome, slug: string) => home.resolve(...ROOT, "projects", slug);
const metaFile = (home: FactoryHome, id: string) => home.resolve(...ROOT, "meta", `${id}.json`);

export function slugFor(company: string, id: string): string {
  const ascii = company
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return `${ascii === "" ? "deck" : ascii}-${id.slice(0, 6)}`;
}

export async function createDeck(home: FactoryHome, input: NewDeckInput): Promise<DeckMeta> {
  const parsed = NewDeckSchema.safeParse(input);
  if (!parsed.success) throw new FactoryError("presentation-invalid", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "));
  const now = new Date().toISOString();
  const id = randomUUID();
  const meta: DeckMeta = {
    id,
    slug: slugFor(parsed.data.company, id),
    ...parsed.data,
    conversation: null,
    brand_approved: false,
    template_approved: false,
    created_at: now,
    updated_at: now,
  };
  await mkdir(deckDir(home, meta.slug), { recursive: true });
  await saveDeck(home, meta);
  return meta;
}

export async function saveDeck(home: FactoryHome, meta: DeckMeta): Promise<void> {
  await atomicWrite(metaFile(home, meta.id), `${JSON.stringify(meta, null, 2)}\n`);
}

export async function getDeck(home: FactoryHome, id: string): Promise<DeckMeta> {
  if (!DeckMetaSchema.shape.id.safeParse(id).success) throw new FactoryError("presentation-not-found", "There is no such presentation");
  let raw: string;
  try {
    raw = await readFile(metaFile(home, id), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new FactoryError("presentation-not-found", "There is no such presentation");
    throw err;
  }
  const parsed = DeckMetaSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new FactoryError("presentation-not-found", "This presentation's record is damaged");
  return parsed.data;
}

export async function listDecks(home: FactoryHome): Promise<DeckMeta[]> {
  const names = await readdir(home.resolve(...ROOT, "meta")).catch(() => [] as string[]);
  const out: DeckMeta[] = [];
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    try {
      out.push(await getDeck(home, name.slice(0, -5)));
    } catch {
      // A damaged record is left out rather than hiding the others.
    }
  }
  return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

/** Removes the record and the project folder. The conversation is removed by the caller, which owns the chat store. */
export async function deleteDeck(home: FactoryHome, id: string): Promise<DeckMeta> {
  const meta = await getDeck(home, id);
  await rm(deckDir(home, meta.slug), { recursive: true, force: true });
  await rm(metaFile(home, id), { force: true });
  return meta;
}
