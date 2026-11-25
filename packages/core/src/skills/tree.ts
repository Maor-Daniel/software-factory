import { createHash } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";
import { sha256File } from "../fsx";

export const MAX_SKILL_FILES = 500;
export const MAX_SKILL_BYTES = 5 * 1024 * 1024;

/** Never copied and never hashed: OS litter and version-control metadata. */
const IGNORED = new Set([".DS_Store", ".git"]);

export interface TreeFile {
  /** Relative, forward-slash path. */
  path: string;
  size: number;
  executable: boolean;
  sha256: string;
}

export interface FileChange {
  path: string;
  /** From the point of view of installing the store copy over the target. */
  change: "add" | "remove" | "change";
}

function unsafe(message: string): FactoryError {
  return new FactoryError("skill-unsafe", message);
}

/**
 * The regular files of a skill folder, sorted by path.
 * Symlinks and special files inside a skill are refused outright, so a copy can never write through a link or follow one out of the tree.
 */
export async function listTree(dir: string): Promise<TreeFile[]> {
  const files: TreeFile[] = [];
  let bytes = 0;

  async function walk(rel: string): Promise<void> {
    const entries = await readdir(path.join(dir, rel), { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED.has(entry.name)) continue;
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) throw unsafe(`contains a symlink: ${childRel}`);
      if (entry.isDirectory()) {
        await walk(childRel);
        continue;
      }
      if (!entry.isFile()) throw unsafe(`contains a special file: ${childRel}`);
      const abs = path.join(dir, ...childRel.split("/"));
      const info = await lstat(abs);
      bytes += info.size;
      if (files.length + 1 > MAX_SKILL_FILES) throw unsafe(`has more than ${MAX_SKILL_FILES} files`);
      if (bytes > MAX_SKILL_BYTES) throw unsafe(`is larger than ${MAX_SKILL_BYTES / 1024 / 1024} MiB`);
      files.push({
        path: childRel,
        size: info.size,
        executable: (info.mode & 0o111) !== 0,
        sha256: await sha256File(abs),
      });
    }
  }

  await walk("");
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** One hash for the whole folder: paths, the executable bit and every file's content. */
export function hashFiles(files: TreeFile[]): string {
  const hash = createHash("sha256");
  for (const f of files) hash.update(`${f.path}\0${f.executable ? "x" : "-"}\0${f.sha256}\n`);
  return hash.digest("hex");
}

export async function hashTree(dir: string): Promise<string> {
  return hashFiles(await listTree(dir));
}

/** Copy exactly the listed files, keeping the executable bit and nothing else about the source's modes. */
export async function copyTree(src: string, dest: string, files: TreeFile[]): Promise<void> {
  await mkdir(dest, { recursive: true });
  for (const f of files) {
    const parts = f.path.split("/");
    const to = path.join(dest, ...parts);
    await mkdir(path.dirname(to), { recursive: true });
    await copyFile(path.join(src, ...parts), to);
    await chmod(to, f.executable ? 0o755 : 0o644);
  }
}

/** What installing `to` over `from` would do, file by file. Unchanged files are omitted. */
export function diffFiles(from: TreeFile[], to: TreeFile[]): FileChange[] {
  const before = new Map(from.map((f) => [f.path, f]));
  const after = new Map(to.map((f) => [f.path, f]));
  const changes: FileChange[] = [];
  for (const [p, f] of after) {
    const old = before.get(p);
    if (!old) changes.push({ path: p, change: "add" });
    else if (old.sha256 !== f.sha256 || old.executable !== f.executable) changes.push({ path: p, change: "change" });
  }
  for (const p of before.keys()) if (!after.has(p)) changes.push({ path: p, change: "remove" });
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
