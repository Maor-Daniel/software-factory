import { randomBytes } from "node:crypto";
import { lstat, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import { scanText } from "../secrets";
import { decodeText } from "../secrets";
import { isSafeRelativePath } from "../schemas";
import { MAX_FILES, MAX_FILE_BYTES, MAX_RESULT_BYTES, WORKER_ID, type Worker, WorkerSchema, type WorkerView } from "./schema";

const ENTRY_ID = /^n-[0-9a-f]{8}$/;

export const newWorkerId = () => `wk-${randomBytes(4).toString("hex")}`;

function assertIds(entry: string, id: string): void {
  if (!ENTRY_ID.test(entry)) throw new FactoryError("worker-invalid", `Not a workspace entry id: ${entry}`);
  if (!WORKER_ID.test(id)) throw new FactoryError("worker-invalid", `Not a worker id: ${id}`);
}

/** Exported with the entry. */
export const workerDir = (home: FactoryHome, entry: string, id: string) => (assertIds(entry, id), home.resolve("workspace", entry, "workers", id));
/** Machine local, never exported: the raw transcript and the scratch folder the worker runs in. */
export const localDir = (home: FactoryHome, id: string) => {
  if (!WORKER_ID.test(id)) throw new FactoryError("worker-invalid", `Not a worker id: ${id}`);
  return home.resolve(".local", "workers", id);
};

export async function writeWorker(home: FactoryHome, w: Worker): Promise<void> {
  await atomicWrite(path.join(workerDir(home, w.entry, w.id), "worker.yaml"), stringify(w));
}

async function readAt(file: string): Promise<Worker | null> {
  try {
    return WorkerSchema.parse(parse(await readFile(file, "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function readWorker(home: FactoryHome, entry: string, id: string): Promise<Worker | null> {
  return readAt(path.join(workerDir(home, entry, id), "worker.yaml"));
}

async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export async function listEntryWorkers(home: FactoryHome, entry: string): Promise<Worker[]> {
  if (!ENTRY_ID.test(entry)) throw new FactoryError("worker-invalid", `Not a workspace entry id: ${entry}`);
  const out: Worker[] = [];
  for (const id of (await names(home.resolve("workspace", entry, "workers"))).filter((n) => WORKER_ID.test(n))) {
    const w = await readWorker(home, entry, id);
    if (w) out.push(w);
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
}

export async function listAllWorkers(home: FactoryHome): Promise<Worker[]> {
  const out: Worker[] = [];
  for (const entry of (await names(home.resolve("workspace"))).filter((n) => ENTRY_ID.test(n))) out.push(...(await listEntryWorkers(home, entry)));
  return out;
}

/** A worker is found by its id alone, so every entry's folder is looked in. */
export async function findWorker(home: FactoryHome, id: string): Promise<Worker> {
  if (!WORKER_ID.test(id)) throw new FactoryError("worker-not-found", `No worker ${id}`);
  for (const entry of (await names(home.resolve("workspace"))).filter((n) => ENTRY_ID.test(n))) {
    const w = await readWorker(home, entry, id);
    if (w) return w;
  }
  throw new FactoryError("worker-not-found", `No worker ${id}`);
}

export async function listWorkerFiles(home: FactoryHome, w: Worker): Promise<{ path: string; bytes: number }[]> {
  const root = path.join(workerDir(home, w.entry, w.id), "files");
  const out: { path: string; bytes: number }[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const n of await names(path.join(root, rel))) {
      const r = rel === "" ? n : `${rel}/${n}`;
      const info = await lstat(path.join(root, r));
      if (info.isDirectory()) await walk(r);
      else if (info.isFile()) out.push({ path: r, bytes: info.size });
    }
  };
  await walk("");
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export async function viewWorker(home: FactoryHome, w: Worker, activity: string | null = null): Promise<WorkerView> {
  const result = await readFile(path.join(workerDir(home, w.entry, w.id), "result.md"), "utf8").catch(() => null);
  return { ...w, result, files: await listWorkerFiles(home, w), activity };
}

/** One promoted file's text. The path is checked twice, as a name and as a real place, so nothing outside the worker's own folder can be read. */
export async function readWorkerFile(home: FactoryHome, w: Worker, rel: string): Promise<string> {
  const bad = () => new FactoryError("worker-not-found", `No file ${rel} in worker ${w.id}`);
  if (!isSafeRelativePath(rel)) throw bad();
  const root = path.join(workerDir(home, w.entry, w.id), "files");
  try {
    const real = await realpath(path.join(root, ...rel.split("/")));
    if (!real.startsWith(`${await realpath(root)}${path.sep}`) || !(await stat(real)).isFile()) throw bad();
    return await readFile(real, "utf8");
  } catch (err) {
    if (err instanceof FactoryError) throw err;
    throw bad();
  }
}

export async function removeWorkerFiles(home: FactoryHome, w: Worker): Promise<void> {
  await rm(workerDir(home, w.entry, w.id), { recursive: true, force: true });
  await rm(localDir(home, w.id), { recursive: true, force: true });
}

const clean = (s: string) => s.replace(/\r\n?/g, "\n");

/**
 * Put the worker's answer in the entry. A secret in it is refused with the rule and line only: the entry is exported, and one secret would fail every export.
 * The text stays in the machine-local transcript.
 */
export async function promoteResult(home: FactoryHome, w: Worker, text: string): Promise<{ ok: true } | { ok: false; summary: string }> {
  const body = clean(text);
  const found = scanText(body);
  if (found.length > 0) return { ok: false, summary: `The answer looks like it holds a secret (${found.map((f) => `${f.rule} on line ${f.line}`).join(", ")}), so it was not saved in the entry. The raw run stays on this machine only` };
  const kept = Buffer.byteLength(body) > MAX_RESULT_BYTES ? `${Buffer.from(body).subarray(0, MAX_RESULT_BYTES).toString("utf8")}\n\n[The answer was cut at ${MAX_RESULT_BYTES / 1024} KiB]\n` : body;
  await atomicWrite(path.join(workerDir(home, w.entry, w.id), "result.md"), kept);
  return { ok: true };
}

/**
 * Copy the text files a worker made in its scratch folder into the entry. A file that is not text, is too big, is over the count, or holds a secret
 * stays in the scratch folder, and is listed with the reason. The text that matched is never stored or shown.
 */
export async function promoteFiles(home: FactoryHome, w: Worker, work: string): Promise<string[]> {
  const kept: string[] = [];
  const root = path.join(workerDir(home, w.entry, w.id), "files");
  const found: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const n of await names(path.join(work, rel))) {
      const r = rel === "" ? n : `${rel}/${n}`;
      const info = await lstat(path.join(work, r));
      if (info.isDirectory()) await walk(r);
      else if (info.isFile()) found.push(r);
    }
  };
  await walk("");
  let taken = 0;
  for (const rel of found.sort()) {
    const why = await (async () => {
      if (!isSafeRelativePath(rel)) return "has a name that cannot be kept";
      if (taken >= MAX_FILES) return `over the limit of ${MAX_FILES} files`;
      const buf = await readFile(path.join(work, rel));
      if (buf.length > MAX_FILE_BYTES) return `larger than ${MAX_FILE_BYTES / 1024} KiB`;
      const text = decodeText(buf);
      if (text === null) return "is not a text file";
      const hits = scanText(clean(text));
      if (hits.length > 0) return `looks like it holds a secret (${hits.map((f) => `${f.rule} on line ${f.line}`).join(", ")})`;
      await atomicWrite(path.join(root, ...rel.split("/")), clean(text));
      taken++;
      return null;
    })();
    if (why) kept.push(`${rel}: kept private, ${why}`);
  }
  return kept;
}
