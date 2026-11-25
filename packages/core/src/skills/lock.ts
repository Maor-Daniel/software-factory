import { readFile } from "node:fs/promises";
import { z } from "zod";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import { type SkillScope, scopeKey } from "./scope";

/**
 * What the factory last wrote into a skill folder on THIS machine: the content hash per installed skill.
 * Comparing it with the folder today is how an edit made outside the factory is detected.
 * It describes machine-local state, so it lives in .local/ and is never exported.
 */
const FILE = ".local/skills-lock.json";

const LockSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), z.object({ sha256: z.string(), at: z.string() })),
});
type Lock = z.infer<typeof LockSchema>;

export function lockKey(scope: SkillScope, name: string): string {
  return `${scopeKey(scope)}/${name}`;
}

export async function readLock(home: FactoryHome): Promise<Lock["entries"]> {
  try {
    return LockSchema.parse(JSON.parse(await readFile(home.resolve(FILE), "utf8"))).entries;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

// Read-modify-write is serialised per home so two parallel installs cannot lose each other's entry.
const queues = new Map<string, Promise<unknown>>();

export function updateLock(home: FactoryHome, change: (entries: Lock["entries"]) => void): Promise<void> {
  const run = async () => {
    const entries = await readLock(home);
    change(entries);
    const lock: Lock = { version: 1, entries };
    await atomicWrite(home.resolve(FILE), `${JSON.stringify(lock, null, 2)}\n`);
  };
  const next = (queues.get(home.root) ?? Promise.resolve()).then(run, run);
  queues.set(
    home.root,
    next.catch(() => undefined),
  );
  return next;
}

export function setLock(home: FactoryHome, scope: SkillScope, name: string, sha256: string): Promise<void> {
  return updateLock(home, (entries) => {
    entries[lockKey(scope, name)] = { sha256, at: new Date().toISOString() };
  });
}

export function clearLock(home: FactoryHome, scope: SkillScope, name: string): Promise<void> {
  return updateLock(home, (entries) => {
    delete entries[lockKey(scope, name)];
  });
}
