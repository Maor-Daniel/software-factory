import { createHash } from "node:crypto";
import { open, readdir, realpath, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { FactoryError } from "../errors";
import { enclosingBare, enclosingRepo, isPermissionDenied } from "../folders";
import { type Run, runCommand } from "../run-command";
import { scanText } from "../secrets";
import { CATEGORIES, type Category, classify } from "./classify";

/**
 * Works out, without changing anything, which files of a folder would go into which sub-folder.
 * The list it returns is what the person is shown, and what is moved is exactly that list.
 */

export interface OrganizeMove {
  /** Where the file is now, relative to the folder that is organized. */
  from: string;
  /** Where it would go, relative to the same folder. */
  to: string;
  category: Category;
  reason: string;
}

export interface SkippedFile {
  path: string;
  reason: string;
}

export interface OrganizePreview {
  /** The folder, with any links in its path followed. */
  folder: string;
  moves: OrganizeMove[];
  /** How many files go into each folder, by the name of the folder. */
  counts: Record<string, number>;
  /** The first files that stay where they are, with why. */
  skipped: SkippedFile[];
  /** How many files stay in all, which can be more than are listed. */
  skippedCount: number;
  /** Things the person should know before saying yes. */
  warnings: string[];
  /** There are more files than the limit, so none of them were planned. */
  tooMany: boolean;
  limit: number;
  /** In words, why this folder cannot be organized, or null when it can. */
  blocked: string | null;
  /** Identifies this exact list. Moving with it refuses if the folder has changed since. */
  fingerprint: string;
  /** The hidden folder the record of what was moved is kept in. */
  recordFolder: string;
}

export interface PlannerOptions {
  homeDir?: string;
  /** The most files that are looked at. */
  maxFiles?: number;
  /** A file bigger than this stays where it is. */
  maxFileBytes?: number;
  run?: Run;
  env?: NodeJS.ProcessEnv;
}

export const RECORD_FOLDER = ".factory-organize";
export const MAX_ORGANIZE_FILES = 5000;
export const MAX_ORGANIZE_FILE_BYTES = 4 * 1024 * 1024 * 1024;
const HEAD_BYTES = 8192;
const MAX_SKIPPED_SHOWN = 50;
const SYSTEM_FOLDERS = ["/System", "/usr", "/bin", "/sbin", "/etc", "/Library", "/Applications", "/dev", "/proc", "/sys", "/boot", "/lib", "/lib64"];
const SYSTEM_PARENTS = ["/", "/Users", "/Volumes", "/home", "/private", "/var", "/opt", "/mnt", "/tmp"];
// A `.key` file is not here on purpose: it is a Keynote presentation as often as a private key, and a private key in text is caught by what is read of its start.
const SECRET_NAME = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|credentials?|secrets?|.*\.(?:pem|p12|pfx|keystore|jks|ppk)|.*(?:token|password|passwd)s?\.(?:txt|json|ya?ml))$/i;

const refused = (message: string) => new FactoryError("organize-refused", message);

async function readHead(file: string): Promise<Buffer | null> {
  let fh;
  try {
    fh = await open(file, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

/** The name a file gets when another one is already there: `name (2).ext`. Case does not matter, because some disks do not tell names apart by it. */
export function freeName(name: string, taken: (candidate: string) => boolean): string {
  if (!taken(name)) return name;
  const ext = path.extname(name);
  const stem = ext === "" || ext === name ? name : name.slice(0, -ext.length);
  const suffix = ext === name ? "" : ext;
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${stem} (${n})${suffix}`;
    if (!taken(candidate)) return candidate;
  }
  throw refused(`Too many files are named like ${name}`);
}

/** Why a folder may not be organized at all, in words, or null. */
export async function blockedReason(root: string, homeDir: string): Promise<string | null> {
  const home = await realpath(homeDir).catch(() => homeDir);
  if (root === home) return "This is your home folder, and it holds your whole account. Pick a folder inside it.";
  if (SYSTEM_PARENTS.includes(root) || path.dirname(root) === root) return "This is the top of a disk or a folder that holds other people's folders, and it is not one to organize.";
  if (SYSTEM_FOLDERS.some((f) => root === f || root.startsWith(`${f}/`))) return "This is a system folder. Moving files in it could stop the computer from working properly.";
  if (root === path.join(home, "Library") || root.startsWith(`${path.join(home, "Library")}/`)) return "This is your Library folder, where apps keep their own files. Moving them would break the apps.";
  const bare = await enclosingBare(root);
  if (bare !== null) return `This is a bare git repository${bare === root ? "" : ` (${bare})`}, or inside one. It holds the history of a project, and its files are not to be moved.`;
  return null;
}

export class OrganizePlanner {
  private readonly homeDir: string;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly run: Run;
  private readonly env: NodeJS.ProcessEnv;

  constructor(opts: PlannerOptions = {}) {
    this.homeDir = opts.homeDir ?? homedir();
    this.maxFiles = opts.maxFiles ?? MAX_ORGANIZE_FILES;
    this.maxFileBytes = opts.maxFileBytes ?? MAX_ORGANIZE_FILE_BYTES;
    this.run = opts.run ?? runCommand;
    this.env = { ...(opts.env ?? process.env), GIT_TERMINAL_PROMPT: "0" };
  }

  async folderOf(folder: string): Promise<string> {
    const root = await realpath(path.resolve(folder)).catch(() => null);
    if (root === null || !(await stat(root).catch(() => null))?.isDirectory()) throw new FactoryError("folder-not-found", `Not a folder: ${folder}`);
    return root;
  }

  /** The names git tracks inside this folder, relative to it. Those are part of a project, so they are never moved. */
  private async tracked(root: string): Promise<Set<string> | null> {
    const res = await this.run("git", ["-C", root, "ls-files", "-z"], { env: this.env, timeoutMs: 30_000, maxBuffer: 64 * 1024 * 1024 });
    if (res.code !== 0) return null;
    return new Set(res.stdout.split("\0").filter((n) => n !== ""));
  }

  async preview(folder: string): Promise<OrganizePreview> {
    this.dirCache = new Map();
    const root = await this.folderOf(folder);
    const empty: OrganizePreview = { folder: root, moves: [], counts: {}, skipped: [], skippedCount: 0, warnings: [], tooMany: false, limit: this.maxFiles, blocked: null, fingerprint: "", recordFolder: RECORD_FOLDER };
    const blocked = await blockedReason(root, this.homeDir);
    if (blocked !== null) return { ...empty, blocked };

    const warnings: string[] = [];
    const repo = await enclosingRepo(root);
    let tracked = new Set<string>();
    if (repo !== null) {
      const listed = await this.tracked(root);
      if (listed === null) return { ...empty, blocked: "This folder is part of a git checkout, and git could not say which of its files it tracks. Nothing is moved, so that no file of the project is taken out of place." };
      tracked = listed;
      warnings.push(`This folder is part of a git checkout${repo === root ? "" : ` (${repo})`}. Files that git tracks stay where they are, and only files it does not track are moved.`);
    }

    const folderNames = new Set<string>(CATEGORIES.map((c) => c.toLowerCase()));
    folderNames.add(RECORD_FOLDER);
    const moves: OrganizeMove[] = [];
    const skipped: SkippedFile[] = [];
    let skippedCount = 0;
    let seen = 0;
    let tooMany = false;
    const skip = (rel: string, reason: string) => {
      skippedCount++;
      if (skipped.length < MAX_SKIPPED_SHOWN) skipped.push({ path: rel, reason });
    };

    const scan = async (): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(root, { withFileTypes: true });
      } catch (err) {
        if (isPermissionDenied(err)) throw refused(`This folder cannot be read: ${root}. The system may be keeping it private from the factory`);
        throw err;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      // What is already here, by lower case name, so that a new name never lands on an old one, even on a disk that ignores case.
      const present = new Map<string, Dirent>();
      for (const e of entries) present.set(e.name.toLowerCase(), e);
      const planned = new Set<string>();
      const folderFor = new Map<Category, string | null>();

      for (const entry of entries) {
        if (tooMany) return;
        const rel = entry.name;
        if (entry.isDirectory()) continue;
        if (entry.name.startsWith(".")) {
          skip(rel, "It is a hidden file");
          continue;
        }
        if (entry.isSymbolicLink()) {
          skip(rel, "It is a link");
          continue;
        }
        if (!entry.isFile()) {
          skip(rel, "It is not an ordinary file");
          continue;
        }
        if (++seen > this.maxFiles) {
          tooMany = true;
          return;
        }
        if (tracked.has(rel)) {
          skip(rel, "git tracks it");
          continue;
        }
        const abs = path.join(root, rel);
        const info = await stat(abs).catch(() => null);
        if (info === null) continue;
        if (info.size > this.maxFileBytes) {
          skip(rel, "It is very large, so it is left alone");
          continue;
        }
        if (SECRET_NAME.test(entry.name)) {
          skip(rel, "Its name looks like a key or a secret");
          continue;
        }
        const head = await readHead(abs);
        // Only the first few KB are read, only here, and what was read is never kept or sent anywhere.
        if (head !== null && !head.subarray(0, 4096).includes(0) && scanText(head.toString("utf8")).length > 0) {
          skip(rel, "It looks like it holds a secret");
          continue;
        }
        const { category, reason } = classify(rel, head);
        if (!folderFor.has(category)) {
          const there = present.get(category.toLowerCase());
          // Reuse a folder that is already there, whatever its capital letters. A file with that name is in the way.
          folderFor.set(category, there === undefined ? category : there.isDirectory() ? there.name : null);
        }
        const chosen = folderFor.get(category) ?? null;
        if (chosen === null) {
          skip(rel, `A file named ${category} is where its folder would go`);
          continue;
        }
        const toDir = chosen;
        // The folder may already hold files, so what is taken there is looked up once, then kept for the rest of this folder.
        const taken = await this.takenNames(path.join(root, toDir), planned, toDir);
        const name = freeName(entry.name, (n) => taken(n));
        planned.add(`${toDir}/${name}`.toLowerCase());
        moves.push({ from: rel, to: `${toDir}/${name}`, category, reason });
        if (name !== entry.name) moves[moves.length - 1] = { ...(moves[moves.length - 1] as OrganizeMove), reason: `${reason}. Another file has its name, so it is renamed` };
      }
    };
    await scan();

    if (tooMany) {
      return { ...empty, tooMany: true, warnings, skippedCount, skipped, blocked: null };
    }
    const counts: Record<string, number> = {};
    for (const m of moves) counts[m.category] = (counts[m.category] ?? 0) + 1;
    warnings.push(`A hidden folder named ${RECORD_FOLDER} is kept in this folder. It is the record that lets this be undone.`);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(moves.map((m) => [m.from, m.to])))
      .digest("hex");
    return { ...empty, moves, counts, skipped, skippedCount, warnings, fingerprint };
  }

  private dirCache = new Map<string, Set<string>>();

  private async takenNames(absDir: string, planned: Set<string>, relDir: string): Promise<(name: string) => boolean> {
    let existing = this.dirCache.get(absDir);
    if (existing === undefined) {
      existing = new Set((await readdir(absDir).catch(() => [] as string[])).map((n) => n.toLowerCase()));
      this.dirCache.set(absDir, existing);
    }
    const names = existing;
    return (name) => names.has(name.toLowerCase()) || planned.has(`${relDir}/${name}`.toLowerCase());
  }
}
