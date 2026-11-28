import { randomBytes } from "node:crypto";
import { readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import { recordEvent } from "../ledger";
import { listItems } from "../pipeline/items";
import { listProjects } from "../projects";
import { serial } from "../queue";
import { cleanTags, cleanTitle, listReferences } from "../references";
import { PROJECT_NAME } from "../schemas";
import { scanText } from "../secrets";

export const WORKSPACE_KINDS = ["research", "presentation", "learning", "other"] as const;
export const WORKSPACE_STATUSES = ["open", "in-progress", "done"] as const;
export const MAX_NOTES_BYTES = 256 * 1024;
const ENTRY_ID = /^n-[0-9a-f]{8}$/;

export const WorkspaceEntrySchema = z.object({
  id: z.string().regex(ENTRY_ID),
  // No longer asked for. An entry written before that keeps the one it has, and the API still accepts it.
  kind: z.enum(WORKSPACE_KINDS).optional(),
  title: z.string().min(1).max(200),
  /** A folder on this machine that chats and Claude Code started from the entry work in. The real path, so a link cannot move it later. */
  directory: z.string().min(1).max(4096).optional(),
  status: z.enum(WORKSPACE_STATUSES).default("open"),
  tags: z.array(z.string().min(1)).default([]),
  links: z
    .object({
      references: z.array(z.string()).default([]),
      items: z.array(z.string()).default([]),
      // Names of factory projects. An entry written before this existed has none.
      projects: z.array(z.string().regex(PROJECT_NAME)).default([]),
    })
    .default({ references: [], items: [], projects: [] }),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
});
export type WorkspaceEntry = z.infer<typeof WorkspaceEntrySchema>;
export interface WorkspaceEntryView extends WorkspaceEntry {
  notes: string;
}

const invalid = (message: string) => new FactoryError("workspace-invalid", message);
const queue = (home: FactoryHome, id: string) => `${home.root}\0workspace\0${id}`;

function assertId(id: string): void {
  if (!ENTRY_ID.test(id)) throw invalid(`Not a workspace entry id: ${id}`);
}
const dir = (home: FactoryHome, id: string) => (assertId(id), home.resolve("workspace", id));

/** Notes are kept private text in the export, so a secret in them is refused, with the rule and line but never the text. */
export function cleanNotes(raw: unknown): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters other than a line break and a tab are removed
  const notes = String(raw ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  if (Buffer.byteLength(notes) > MAX_NOTES_BYTES) throw invalid(`Notes can be at most ${MAX_NOTES_BYTES / 1024} KiB`);
  const found = scanText(notes);
  if (found.length > 0) throw invalid(`The notes look like they hold a secret (${found.map((f) => `${f.rule} on line ${f.line}`).join(", ")}). Take it out and save again`);
  return notes;
}

function cleanEnum<T extends string>(raw: unknown, allowed: readonly T[], fallback: T, what: string): T {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (!(allowed as readonly string[]).includes(String(raw))) throw invalid(`Unknown ${what}: ${String(raw)}`);
  return raw as T;
}

async function readNotes(home: FactoryHome, id: string): Promise<string> {
  try {
    return await readFile(home.resolve("workspace", id, "notes.md"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

async function readEntry(home: FactoryHome, id: string): Promise<WorkspaceEntry | null> {
  try {
    return WorkspaceEntrySchema.parse(parse(await readFile(home.resolve("workspace", id, "entry.yaml"), "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function listWorkspace(home: FactoryHome): Promise<WorkspaceEntry[]> {
  let names: string[];
  try {
    names = await readdir(home.resolve("workspace"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: WorkspaceEntry[] = [];
  for (const id of names.filter((n) => ENTRY_ID.test(n))) {
    const e = await readEntry(home, id);
    if (e) out.push(e);
  }
  return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id));
}

export async function getWorkspaceEntry(home: FactoryHome, id: string): Promise<WorkspaceEntryView> {
  assertId(id);
  const e = await readEntry(home, id);
  if (!e) throw new FactoryError("workspace-not-found", `No workspace entry ${id}`);
  return { ...e, notes: await readNotes(home, id) };
}

async function write(home: FactoryHome, entry: WorkspaceEntry, notes: string | undefined): Promise<void> {
  await atomicWrite(home.resolve("workspace", entry.id, "entry.yaml"), stringify(entry));
  if (notes !== undefined) await atomicWrite(home.resolve("workspace", entry.id, "notes.md"), notes);
}

/** A link can only point at something that exists, as a work item's references can. */
async function checkLinks(home: FactoryHome, links: { references: string[]; items: string[]; projects: string[] }): Promise<void> {
  if (links.references.length > 0) {
    const known = new Set((await listReferences(home)).map((r) => r.id));
    const missing = links.references.filter((r) => !known.has(r));
    if (missing.length > 0) throw invalid(`Unknown reference: ${missing.join(", ")}`);
  }
  if (links.items.length > 0) {
    const known = new Set((await listItems(home)).map((i) => i.id));
    const missing = links.items.filter((i) => !known.has(i));
    if (missing.length > 0) throw invalid(`Unknown work item: ${missing.join(", ")}`);
  }
  if (links.projects.length > 0) {
    const known = new Set((await listProjects(home)).map((p) => p.name));
    const missing = links.projects.filter((p) => !known.has(p));
    if (missing.length > 0) throw invalid(`Unknown project: ${missing.join(", ")}`);
  }
}

/** A working folder must be a real folder that exists now. It is stored as its real path, and the top of the disk is refused. */
async function cleanDirectory(input: string): Promise<string> {
  const given = input.trim();
  if (given === "" || !path.isAbsolute(given)) throw invalid("The working folder must be a full path, such as /Users/you/project");
  let real: string;
  try {
    real = await realpath(given);
    if (!(await stat(real)).isDirectory()) throw new Error("not a folder");
  } catch {
    throw invalid(`That is not a folder that exists: ${given}`);
  }
  if (real === path.parse(real).root) throw invalid("Choose a folder, not the whole disk");
  return real;
}

export interface WorkspaceInput {
  title?: string;
  /** The working folder. Null takes it away. */
  directory?: string | null;
  kind?: string;
  status?: string;
  tags?: unknown;
  notes?: string;
  /** The updated_at the editor last saw. A save over a newer one is refused. */
  expected_updated_at?: string;
}

export async function createWorkspaceEntry(home: FactoryHome, input: WorkspaceInput): Promise<WorkspaceEntryView> {
  const now = new Date().toISOString();
  const notes = cleanNotes(input.notes);
  const entry = WorkspaceEntrySchema.parse({
    id: `n-${randomBytes(4).toString("hex")}`,
    ...(input.kind !== undefined ? { kind: cleanEnum(input.kind, WORKSPACE_KINDS, "other", "kind") } : {}),
    title: cleanTitle(input.title),
    ...(typeof input.directory === "string" ? { directory: await cleanDirectory(input.directory) } : {}),
    status: cleanEnum(input.status, WORKSPACE_STATUSES, "open", "status"),
    tags: cleanTags(input.tags),
    created_at: now,
    updated_at: now,
  });
  await serial(queue(home, entry.id), () => write(home, entry, notes));
  await recordEvent(home, { type: "workspace.created", data: { id: entry.id, kind: entry.kind } });
  return { ...entry, notes };
}

export async function updateWorkspaceEntry(home: FactoryHome, id: string, patch: WorkspaceInput): Promise<WorkspaceEntryView> {
  assertId(id);
  const result = await serial(queue(home, id), async () => {
    const current = await readEntry(home, id);
    if (!current) throw new FactoryError("workspace-not-found", `No workspace entry ${id}`);
    if (patch.expected_updated_at !== undefined && patch.expected_updated_at !== current.updated_at) {
      throw new FactoryError("workspace-conflict", "This entry was changed somewhere else since you opened it. Reload it and try again");
    }
    const notes = patch.notes === undefined ? undefined : cleanNotes(patch.notes);
    const next = WorkspaceEntrySchema.parse({
      ...current,
      ...(patch.title !== undefined ? { title: cleanTitle(patch.title) } : {}),
      ...(patch.directory !== undefined ? { directory: patch.directory === null ? undefined : await cleanDirectory(patch.directory) } : {}),
      ...(patch.kind !== undefined ? { kind: cleanEnum(patch.kind, WORKSPACE_KINDS, current.kind ?? "other", "kind") } : {}),
      ...(patch.status !== undefined ? { status: cleanEnum(patch.status, WORKSPACE_STATUSES, current.status, "status") } : {}),
      ...(patch.tags !== undefined ? { tags: cleanTags(patch.tags) } : {}),
      updated_at: new Date().toISOString(),
    });
    await write(home, next, notes);
    return { ...next, notes: notes ?? (await readNotes(home, id)) };
  });
  await recordEvent(home, { type: "workspace.updated", data: { id } });
  return result;
}

export interface LinkChange {
  references?: string[];
  items?: string[];
  projects?: string[];
}

/** Add or remove links to references, work items and projects. Unknown targets are refused when adding; removing one that is gone is always allowed. */
export async function changeWorkspaceLinks(home: FactoryHome, id: string, op: "link" | "unlink", change: LinkChange): Promise<WorkspaceEntryView> {
  assertId(id);
  const add = { references: change.references ?? [], items: change.items ?? [], projects: change.projects ?? [] };
  if (op === "link") await checkLinks(home, add);
  const result = await serial(queue(home, id), async () => {
    const current = await readEntry(home, id);
    if (!current) throw new FactoryError("workspace-not-found", `No workspace entry ${id}`);
    const merge = (have: string[], more: string[]) => (op === "link" ? [...new Set([...have, ...more])] : have.filter((x) => !more.includes(x)));
    const next: WorkspaceEntry = {
      ...current,
      links: { references: merge(current.links.references, add.references), items: merge(current.links.items, add.items), projects: merge(current.links.projects, add.projects) },
      updated_at: new Date().toISOString(),
    };
    await write(home, next, undefined);
    return { ...next, notes: await readNotes(home, id) };
  });
  await recordEvent(home, { type: `workspace.${op}ed`, data: { id } });
  return result;
}

export async function deleteWorkspaceEntry(home: FactoryHome, id: string): Promise<void> {
  assertId(id);
  await serial(queue(home, id), async () => {
    if (!(await readEntry(home, id))) throw new FactoryError("workspace-not-found", `No workspace entry ${id}`);
    // The entry's workers keep their raw runs on this machine only, outside the entry's folder, so those go with it.
    const workers = await readdir(home.resolve("workspace", id, "workers")).catch(() => [] as string[]);
    for (const w of workers.filter((n) => /^wk-[0-9a-f]{8}$/.test(n))) await rm(home.resolve(".local", "workers", w), { recursive: true, force: true });
    // So do the findings of its interviews, which are the customer's data in short.
    const interviews = await readdir(home.resolve("workspace", id, "interviews")).catch(() => [] as string[]);
    for (const iv of interviews.filter((n) => /^iv-[0-9a-f]{8}$/.test(n))) await rm(home.resolve(".local", "interviews", iv), { recursive: true, force: true });
    await rm(dir(home, id), { recursive: true, force: true });
  });
  await recordEvent(home, { type: "workspace.deleted", data: { id } });
}
