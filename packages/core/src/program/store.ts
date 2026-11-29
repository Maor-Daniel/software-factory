import { readFile, rename, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import { FactoryError } from "../errors";
import { appendJsonl, atomicWrite, readJsonl } from "../fsx";
import type { FactoryHome } from "../home";
import { listProjects } from "../projects";
import { PROJECT_NAME } from "../schemas";
import { scanText } from "../secrets";
import { type Chunk, ChunksFileSchema, HistoryEventSchema, MAX_CONTEXT_CHARS, PROGRAM_ID, type Program, ProgramSchema } from "./schema";

export const programDir = (home: FactoryHome, project: string, id: string): string => {
  if (!PROJECT_NAME.test(project)) throw new FactoryError("invalid-name", `Invalid project name: ${project}`);
  if (!PROGRAM_ID.test(id)) throw new FactoryError("program-not-found", `No program ${id}`);
  return home.resolve("projects", project, "programs", id);
};

/** A secret is refused with the rule and line only, never the text. */
export function assertNoProgramSecret(text: string, what: string): void {
  const found = scanText(text);
  if (found.length > 0) {
    throw new FactoryError("program-invalid", `${what} looks like it holds a secret (${found.map((f) => `${f.rule} on line ${f.line}`).join(", ")}). Take it out and try again`);
  }
}

export interface StoredProgram {
  program: Program;
  context: string;
  chunks: Chunk[];
}

/** Writes all three files. Every one is scanned for secrets first, and the context is capped. */
export async function writeProgram(home: FactoryHome, p: StoredProgram): Promise<void> {
  if (p.context.length > MAX_CONTEXT_CHARS) throw new FactoryError("program-invalid", `The shared context can be at most ${MAX_CONTEXT_CHARS} characters`);
  assertNoProgramSecret(JSON.stringify([p.program.title, p.program.goal]), "The goal");
  assertNoProgramSecret(p.context, "The shared context");
  assertNoProgramSecret(JSON.stringify(p.chunks), "The chunks");
  const dir = programDir(home, p.program.project, p.program.id);
  await atomicWrite(path.join(dir, "context.md"), p.context);
  await atomicWrite(path.join(dir, "chunks.yaml"), stringify({ chunks: p.chunks }));
  // The program file goes last: it carries the version, so a crash in between never shows a newer version over older chunks.
  await atomicWrite(path.join(dir, "program.yaml"), stringify(p.program));
}

export async function readProgram(home: FactoryHome, project: string, id: string): Promise<StoredProgram | null> {
  const dir = programDir(home, project, id);
  try {
    const program = ProgramSchema.parse(parse(await readFile(path.join(dir, "program.yaml"), "utf8")));
    const context = await readFile(path.join(dir, "context.md"), "utf8").catch(() => "");
    const chunks = ChunksFileSchema.parse(parse(await readFile(path.join(dir, "chunks.yaml"), "utf8").catch(() => "chunks: []"))).chunks;
    return { program, context, chunks };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function listPrograms(home: FactoryHome, project?: string): Promise<StoredProgram[]> {
  const names = project ? [project] : (await listProjects(home)).map((p) => p.name);
  const out: StoredProgram[] = [];
  for (const name of names) {
    for (const id of (await readdir(home.resolve("projects", name, "programs")).catch(() => [] as string[])).filter((i) => PROGRAM_ID.test(i))) {
      const p = await readProgram(home, name, id);
      if (p) out.push(p);
    }
  }
  return out.sort((a, b) => b.program.created_at.localeCompare(a.program.created_at));
}

export async function findProgram(home: FactoryHome, id: string): Promise<StoredProgram> {
  if (PROGRAM_ID.test(id)) {
    for (const name of (await listProjects(home)).map((p) => p.name)) {
      const found = await readProgram(home, name, id);
      if (found) return found;
    }
  }
  throw new FactoryError("program-not-found", `No program ${id}`);
}

export async function appendHistory(home: FactoryHome, program: Pick<Program, "project" | "id">, text: string): Promise<void> {
  await appendJsonl(path.join(programDir(home, program.project, program.id), "history.jsonl"), { ts: new Date().toISOString(), text: text.slice(0, 600) });
}

export async function readHistory(home: FactoryHome, program: Pick<Program, "project" | "id">) {
  return (await readJsonl(path.join(programDir(home, program.project, program.id), "history.jsonl"), HistoryEventSchema)).items;
}

/** Moves the program's folder to `.local/deleted-programs`, like a deleted item. The items it launched stay. */
export async function deleteProgram(home: FactoryHome, program: Pick<Program, "project" | "id">): Promise<void> {
  const target = home.resolve(".local", "deleted-programs", `${program.id}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  await mkdir(path.dirname(target), { recursive: true });
  await rename(programDir(home, program.project, program.id), target);
}
