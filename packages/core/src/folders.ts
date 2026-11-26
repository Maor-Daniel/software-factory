import type { Dirent } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { FactoryError } from "./errors";

/**
 * The folders inside one folder, for a screen that lets someone find a project by browsing instead of typing its path.
 * Only names are read. No file is opened, and files are not listed.
 */
export interface FolderEntry {
  name: string;
  /** The folder is the root of a git checkout: it has a `.git` folder, or a `.git` file as a linked worktree does. */
  git: boolean;
  /** The name is a link to a folder somewhere else. */
  link: boolean;
}

export interface FolderListing {
  /** The folder that was listed, with any links in its path followed, so that going up from it is always the real parent. */
  path: string;
  /** The folder that holds this one. Null at the top of the disk. */
  parent: string | null;
  /** This folder is itself the root of a git checkout. */
  git: boolean;
  /** The root of the git checkout that holds this folder, this folder itself included. Null when it is not in one. */
  repo: string | null;
  /** This folder is a bare git repository: the history of a project, with no files to build in. */
  bare: boolean;
  folders: FolderEntry[];
  /** How many folders whose names start with a dot were left out. */
  hiddenCount: number;
  /** There were more folders than the limit, and only the first ones are in the list. */
  truncated: boolean;
}

export interface ListFoldersOptions {
  /** Include folders whose names start with a dot. */
  showHidden?: boolean;
  /** Most folders to return. */
  limit?: number;
  /** Folders that are not looked into to see whether they are git checkouts. Only tests replace this. */
  isPrivate?: (folder: string) => boolean;
}

export const MAX_FOLDERS = 1000;

/** How many `.git` checks run at once. A folder can hold thousands of entries, and each check is a call to the disk. */
const CHECK_BATCH = 64;

/** Folder names in the order a person expects: by letters whatever their case, and a fixed order for names that differ only in case. */
export const compareFolderNames = (a: string, b: string): number => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

/** The system refused to let the factory in. On a Mac that is also what a folder the user has not allowed access to answers with. */
export const isPermissionDenied = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
};

/**
 * Folders that the system keeps private from programs. The first time anything looks inside one, a Mac asks the person whether to allow it.
 * Looking for `.git` in every folder of the home folder would ask about these without the person having chosen to open them,
 * so they are listed like any other folder but not probed. Opening one is the person's choice, and then it is looked into as usual.
 */
export function systemPrivateFolders(home: string, platform: NodeJS.Platform = process.platform): (folder: string) => boolean {
  if (platform !== "darwin") return () => false;
  const inHome = new Set(["Desktop", "Documents", "Downloads"].map((name) => path.join(home, name)));
  return (folder) => inHome.has(folder) || path.dirname(folder) === "/Volumes";
}

/** Looks for a `.git` in this folder and then in each folder above it. Only the folder that was asked about and the ones above it are looked at. */
export async function enclosingRepo(from: string): Promise<string | null> {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (await exists(path.join(dir, ".git"))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * A bare git repository has no `.git` folder. It is the repository itself, with HEAD, objects and refs where a checkout has its files.
 * Putting it under git, or building in it, would be wrong, so it has to be recognised.
 */
export async function isBareRepository(dir: string): Promise<boolean> {
  const [head, objects, refs] = await Promise.all([
    stat(path.join(dir, "HEAD")).then((s) => s.isFile(), () => false),
    stat(path.join(dir, "objects")).then((s) => s.isDirectory(), () => false),
    stat(path.join(dir, "refs")).then((s) => s.isDirectory(), () => false),
  ]);
  return head && objects && refs;
}

/** The bare repository that this folder is, or is inside. Null when there is none. */
export async function enclosingBare(from: string): Promise<string | null> {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (await isBareRepository(dir)) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

const exists = (target: string): Promise<boolean> =>
  stat(target).then(
    () => true,
    () => false,
  );

export async function listFolders(given: string, opts: ListFoldersOptions = {}): Promise<FolderListing> {
  const limit = opts.limit ?? MAX_FOLDERS;
  let real: string;
  try {
    real = await realpath(path.resolve(given));
  } catch {
    throw new FactoryError("folder-not-found", `Not a folder: ${given}`);
  }

  let entries: Dirent[];
  try {
    entries = await readdir(real, { withFileTypes: true });
  } catch (err) {
    if (isPermissionDenied(err)) {
      throw new FactoryError("folder-unreadable", `This folder cannot be read: ${real}. The system may be keeping it private from the factory`);
    }
    // Not a folder after all: a file, or something that has gone since the path was looked up.
    throw new FactoryError("folder-not-found", `Not a folder: ${given}`);
  }

  // A link counts when it leads to a folder. One that leads nowhere, or to a file, is not a place to go.
  const found: { name: string; link: boolean }[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) found.push({ name: entry.name, link: false });
    else if (entry.isSymbolicLink() && (await stat(path.join(real, entry.name)).catch(() => null))?.isDirectory()) found.push({ name: entry.name, link: true });
  }

  const shown = opts.showHidden === true ? found : found.filter((f) => !f.name.startsWith("."));
  const hiddenCount = found.length - shown.length;
  shown.sort((a, b) => compareFolderNames(a.name, b.name));
  const kept = shown.slice(0, limit);

  const isPrivate = opts.isPrivate ?? systemPrivateFolders(await realpath(homedir()).catch(() => homedir()));
  const folders: FolderEntry[] = [];
  for (let i = 0; i < kept.length; i += CHECK_BATCH) {
    const batch = kept.slice(i, i + CHECK_BATCH);
    const gits = await Promise.all(batch.map((f) => (isPrivate(path.join(real, f.name)) ? false : exists(path.join(real, f.name, ".git")))));
    batch.forEach((f, n) => folders.push({ name: f.name, git: gits[n] === true, link: f.link }));
  }

  const up = path.dirname(real);
  const repo = await enclosingRepo(real);
  return {
    path: real,
    parent: up === real ? null : up,
    git: repo === real,
    repo,
    bare: await isBareRepository(real),
    folders,
    hiddenCount,
    truncated: shown.length > kept.length,
  };
}
