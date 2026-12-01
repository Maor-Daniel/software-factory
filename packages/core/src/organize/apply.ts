import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rmdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { FactoryError } from "../errors";
import { appendJsonl, atomicWrite, readJsonl } from "../fsx";
import { serial } from "../queue";
import { type OrganizePlanner, type OrganizePreview, RECORD_FOLDER } from "./plan";

/**
 * Moves the files of a preview, and puts them back.
 * The record of a run is written before the first file moves, and each move is appended to it as it is done, so a crash in the middle still leaves what is needed to undo it.
 */

export interface OrganizeResult {
  id: string;
  folder: string;
  /** How many files were planned, and how many were moved. */
  total: number;
  moved: number;
  /** The file that stopped the run, and why. Null when all of it was done. What was moved before it stays moved, and can be undone. */
  failure: { path: string; message: string } | null;
  /** How many files are in each folder now, by the name of the folder. */
  counts: Record<string, number>;
}

export interface UndoResult {
  id: string;
  restored: number;
  /** Files that were not put back, and why. */
  skipped: { path: string; reason: string }[];
}

export interface OrganizeRun {
  id: string;
  at: string;
  moved: number;
  undone: boolean;
}

export interface ApplyRequest {
  /** The fingerprint of the preview that was shown. When it no longer matches, nothing is moved. */
  fingerprint?: string;
}

const ManifestSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  at: z.string(),
  moves: z.array(z.object({ from: z.string(), to: z.string(), category: z.string() })),
});
const DoneSchema = z.union([
  z.object({ kind: z.literal("dir"), dir: z.string() }),
  z.object({ kind: z.literal("move"), from: z.string(), to: z.string(), size: z.number(), mtimeMs: z.number() }),
]);

const refused = (message: string) => new FactoryError("organize-refused", message);
const exists = (target: string) => lstat(target).then(() => true, () => false);

/** A path from a record, which is a file the person could have edited, must stay inside the folder. */
function inside(root: string, rel: string): string {
  const abs = path.resolve(root, rel);
  if (path.isAbsolute(rel) || (abs !== root && !abs.startsWith(`${root}${path.sep}`))) throw refused("The record of what was moved names a place outside this folder, so it is not used");
  return abs;
}

const recordDir = (root: string) => path.join(root, RECORD_FOLDER);
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

export async function applyOrganize(planner: OrganizePlanner, folder: string, req: ApplyRequest = {}): Promise<OrganizeResult> {
  const root = await planner.folderOf(folder);
  return serial(`organize\0${root}`, async () => {
    // The folder is looked at again now. What the person agreed to is what they were shown, and nothing else.
    const plan: OrganizePreview = await planner.preview(root);
    if (plan.blocked !== null) throw refused(plan.blocked);
    if (plan.tooMany) throw refused(`This folder has more than ${plan.limit} files. Organize a smaller folder.`);
    if (plan.moves.length === 0) throw refused("There is nothing to move.");
    if (req.fingerprint !== undefined && req.fingerprint !== plan.fingerprint) {
      throw refused("The files in this folder changed after the preview was made. Look at the preview again before moving them.");
    }

    const id = `${stamp()}-${randomBytes(2).toString("hex")}`;
    const manifest = recordDir(root);
    await atomicWrite(path.join(manifest, `${id}.json`), `${JSON.stringify({ version: 1, id, at: new Date().toISOString(), moves: plan.moves.map((m) => ({ from: m.from, to: m.to, category: m.category })) }, null, 2)}\n`);
    const done = path.join(manifest, `${id}.done.jsonl`);

    const counts: Record<string, number> = {};
    let moved = 0;
    let failure: OrganizeResult["failure"] = null;
    for (const m of plan.moves) {
      try {
        const from = inside(root, m.from);
        const to = inside(root, m.to);
        const info = await lstat(from);
        if (!info.isFile()) throw new Error("it is no longer an ordinary file");
        if (await exists(to)) throw new Error("something is already at the place it would go");
        // Make the folder it goes into, and write down that this run made it, so that undoing can take it away again if it is empty.
        const dir = path.dirname(to);
        if (!(await exists(dir))) {
          await mkdir(dir, { recursive: true });
          await appendJsonl(done, { kind: "dir", dir: path.relative(root, dir) });
        }
        await rename(from, to);
        await appendJsonl(done, { kind: "move", from: m.from, to: m.to, size: info.size, mtimeMs: info.mtimeMs });
        moved++;
        const folderName = path.relative(root, dir).split(path.sep).pop() ?? "";
        counts[folderName] = (counts[folderName] ?? 0) + 1;
      } catch (err) {
        failure = { path: m.from, message: (err as NodeJS.ErrnoException).code === "EACCES" || (err as NodeJS.ErrnoException).code === "EPERM" ? "The system did not allow it. On a Mac, this folder may need to be allowed under Privacy & Security" : (err as Error).message };
        break;
      }
    }
    return { id, folder: root, total: plan.moves.length, moved, failure, counts };
  });
}

async function listRuns(root: string): Promise<OrganizeRun[]> {
  const names = await readdir(recordDir(root)).catch(() => [] as string[]);
  const runs = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.endsWith(".undone.json")) continue;
    const id = name.slice(0, -".json".length);
    const manifest = ManifestSchema.safeParse(await readFile(path.join(recordDir(root), name), "utf8").then((t) => JSON.parse(t) as unknown).catch(() => null));
    if (!manifest.success || manifest.data.id !== id) continue;
    const doneRecords = (await readJsonl(path.join(recordDir(root), `${id}.done.jsonl`), DoneSchema)).items;
    const undone = await exists(path.join(recordDir(root), `${id}.undone.json`));
    runs.push({ id, at: manifest.data.at, moved: doneRecords.filter((r) => r.kind === "move").length, undone });
  }
  return runs.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

export async function organizeHistory(planner: OrganizePlanner, folder: string): Promise<OrganizeRun[]> {
  const root = await planner.folderOf(folder);
  return listRuns(root);
}

export async function undoOrganize(planner: OrganizePlanner, folder: string, id?: string): Promise<UndoResult> {
  const root = await planner.folderOf(folder);
  return serial(`organize\0${root}`, async () => {
    const runs = await listRuns(root);
    const run = id === undefined ? runs.find((r) => !r.undone) : runs.find((r) => r.id === id);
    if (run === undefined) throw refused(id === undefined ? "There is nothing here to undo." : "There is no such run to undo.");
    if (run.undone) throw refused("That run was already undone.");

    const records = (await readJsonl(path.join(recordDir(root), `${run.id}.done.jsonl`), DoneSchema)).items;
    const skipped: UndoResult["skipped"] = [];
    let restored = 0;
    // Newest first, so a file that was renamed on the way in is put back before anything else is looked at.
    for (const r of [...records].reverse()) {
      if (r.kind !== "move") continue;
      try {
        const from = inside(root, r.from);
        const to = inside(root, r.to);
        const now = await lstat(to).catch(() => null);
        if (now === null) {
          skipped.push({ path: r.to, reason: "It is not there any more" });
          continue;
        }
        if (!now.isFile() || now.size !== r.size || Math.abs(now.mtimeMs - r.mtimeMs) > 1) {
          skipped.push({ path: r.to, reason: "It was changed after it was moved, so it is left where it is" });
          continue;
        }
        if (await exists(from)) {
          skipped.push({ path: r.to, reason: "Something else is at its old place now" });
          continue;
        }
        await mkdir(path.dirname(from), { recursive: true });
        await rename(to, from);
        restored++;
      } catch (err) {
        skipped.push({ path: r.to, reason: (err as Error).message });
      }
    }
    // The folders this run made are taken away again if nothing is left in them. Deepest first.
    const made = records.filter((r) => r.kind === "dir").map((r) => (r as { dir: string }).dir);
    for (const dir of made.sort((a, b) => b.length - a.length)) {
      try {
        await rmdir(inside(root, dir));
      } catch {
        // Not empty, or already gone: either way it stays.
      }
    }
    await atomicWrite(path.join(recordDir(root), `${run.id}.undone.json`), `${JSON.stringify({ at: new Date().toISOString(), restored })}\n`);
    return { id: run.id, restored, skipped };
  });
}
