import { randomUUID } from "node:crypto";
import { readFile, readdir, rm } from "node:fs/promises";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import { DREAM_ID, type DreamMeta, DreamMetaSchema, emptyBrief, emptyCoverage } from "./types";

/**
 * Dreams live in the factory's machine-local area and are never exported: an idea can hold anything the person typed, secrets included.
 * Each dream is a small record (`meta/<id>.json`). The conversation behind it is kept by the chat store.
 */
const ROOT = [".local", "dreamer"] as const;

const metaFile = (home: FactoryHome, id: string) => home.resolve(...ROOT, "meta", `${id}.json`);
/** A neutral, empty folder for the worker to run in: never the factory home, which holds the API token. */
export const dreamerCwd = (home: FactoryHome) => home.resolve(...ROOT, "cwd");
export const dreamerAgentFile = (home: FactoryHome) => home.resolve(...ROOT, "worker", "agent.md");

export async function createDreamRecord(home: FactoryHome, conversation: string): Promise<DreamMeta> {
  const now = new Date().toISOString();
  const meta: DreamMeta = {
    id: randomUUID(),
    title: "New dream",
    conversation,
    coverage: emptyCoverage(),
    brief: emptyBrief(),
    feasibility: null,
    ready: false,
    // The canned opening asks about the problem.
    asked: ["problem"],
    promoted: null,
    created_at: now,
    updated_at: now,
  };
  await saveDream(home, meta);
  return meta;
}

export async function saveDream(home: FactoryHome, meta: DreamMeta): Promise<void> {
  await atomicWrite(metaFile(home, meta.id), `${JSON.stringify(meta, null, 2)}\n`);
}

export async function getDream(home: FactoryHome, id: string): Promise<DreamMeta> {
  if (!DREAM_ID.test(id)) throw new FactoryError("dream-not-found", "There is no such dream");
  let raw: string;
  try {
    raw = await readFile(metaFile(home, id), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new FactoryError("dream-not-found", "There is no such dream");
    throw err;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new FactoryError("dream-not-found", "This dream's record is damaged");
  }
  const parsed = DreamMetaSchema.safeParse(json);
  if (!parsed.success) throw new FactoryError("dream-not-found", "This dream's record is damaged");
  return parsed.data;
}

export async function listDreams(home: FactoryHome): Promise<DreamMeta[]> {
  const names = await readdir(home.resolve(...ROOT, "meta")).catch(() => [] as string[]);
  const out: DreamMeta[] = [];
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    try {
      out.push(await getDream(home, name.slice(0, -5)));
    } catch {
      // A damaged record is left out rather than hiding the others.
    }
  }
  return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

/** Removes the record. The conversation is removed by the caller, which owns the chat store. */
export async function deleteDreamRecord(home: FactoryHome, id: string): Promise<void> {
  await getDream(home, id);
  await rm(metaFile(home, id), { force: true });
}
