import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";
import { listProjects } from "../projects";
import { readLock, lockKey } from "./lock";
import { type SkillMeta, parseSkillMd } from "./skill-md";
import {
  GLOBAL_SCOPE,
  SKILL_NAME,
  type SkillScope,
  type SkillsContext,
  storeDirFor,
  targetDirFor,
} from "./scope";
import { hashTree } from "./tree";

/** Skills that other tools install and own. Shown read-only. */
export const TOOL_MANAGED: ReadonlySet<string> = new Set(["no-mistakes"]);
/** Folders the desktop app keeps inside the skill folder. They are never read as skills and never touched. */
export const APP_MANAGED: ReadonlySet<string> = new Set(["synced"]);

export type SkillSource = "factory" | "linked" | "tool-managed" | "unmanaged" | "app-managed" | "other";

/**
 * How a factory skill's three hashes relate: S (the factory's copy), T (the skill folder today) and L (what the factory last wrote there).
 *  - missing: not in the skill folder
 *  - in-sync: T equals S
 *  - outdated: the factory copy changed since the install; the folder is untouched (safe to update)
 *  - drift: the folder was edited outside the factory; the factory copy is unchanged
 *  - conflict: both changed
 *  - foreign-copy: a same-named folder the factory did not write and that differs
 *  - blocked: cannot be written safely (symlink, file, unsafe contents)
 *  - no-target: this machine has no skill folder for the scope (project without a checkout)
 */
export type SyncState =
  | "missing"
  | "in-sync"
  | "outdated"
  | "drift"
  | "conflict"
  | "foreign-copy"
  | "blocked"
  | "no-target";

export type SkillAction = "adopt" | "install" | "overwrite" | "uninstall" | "edit" | "delete";

export interface SkillRow {
  scope: SkillScope;
  name: string;
  source: SkillSource;
  /** Only factory skills have a sync state. */
  state: SyncState | null;
  description: string | null;
  /** The skill's SKILL.md is usable. */
  valid: boolean;
  problems: string[];
  /** Why the factory leaves this alone or cannot write it, when that is not obvious. */
  note: string | null;
  inStore: boolean;
  /** The factory has installed it into this machine's skill folder. */
  installed: boolean;
  targetPath: string | null;
  /** For symlinks: where the link points. */
  linkTarget: string | null;
  actions: SkillAction[];
}

export interface ScopeInfo {
  scope: SkillScope;
  targetDir: string | null;
  note: string | null;
}

export interface Inventory {
  scopes: ScopeInfo[];
  rows: SkillRow[];
}

export function syncState(s: string, t: string | null, l: string | null): SyncState {
  if (t === null) return "missing";
  if (t === s) return "in-sync";
  if (l === null) return "foreign-copy";
  if (t === l) return "outdated";
  if (s === l) return "drift";
  return "conflict";
}

interface TargetEntry {
  name: string;
  kind: "dir" | "symlink" | "file" | "other";
}

export async function listStoreNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && SKILL_NAME.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

async function listTargetEntries(dir: string): Promise<TargetEntry[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => !e.name.startsWith(".")) // hidden names include the factory's own temporary folders
      .map((e) => ({
        name: e.name,
        kind: e.isSymbolicLink() ? "symlink" : e.isDirectory() ? "dir" : e.isFile() ? "file" : "other",
      }));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
}

export async function readSkillMeta(dir: string, name: string): Promise<SkillMeta | null> {
  try {
    return parseSkillMd(await readFile(path.join(dir, "SKILL.md"), "utf8"), name);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

async function storeRow(
  ctx: SkillsContext,
  scope: SkillScope,
  name: string,
  targetDir: string | null,
  entry: TargetEntry | undefined,
  lock: Record<string, { sha256: string }>,
): Promise<SkillRow> {
  const storePath = path.join(storeDirFor(ctx, scope), name);
  const targetPath = targetDir ? path.join(targetDir, name) : null;
  const meta = await readSkillMeta(storePath, name);
  const problems = [...(meta?.problems ?? ["SKILL.md is missing"])];

  let s: string | null = null;
  try {
    s = await hashTree(storePath);
  } catch (err) {
    if (!(err instanceof FactoryError)) throw err;
    problems.push(err.message);
  }

  const l = lock[lockKey(scope, name)]?.sha256 ?? null;
  let state: SyncState;
  let note: string | null = null;
  let linkTarget: string | null = null;

  if (targetDir === null || targetPath === null) {
    state = "no-target";
  } else if (!entry) {
    state = "missing";
  } else if (entry.kind === "symlink") {
    state = "blocked";
    linkTarget = await realpath(targetPath).catch(() => null);
    note = "A symlink in the skill folder. Another tool manages it, so the factory will not write through it";
  } else if (entry.kind !== "dir") {
    state = "blocked";
    note = "Something that is not a folder is in the way";
  } else {
    try {
      const t = await hashTree(targetPath);
      state = s === null ? "blocked" : syncState(s, t, l);
    } catch (err) {
      if (!(err instanceof FactoryError)) throw err;
      state = "blocked";
      note = `The installed copy ${err.message}`;
    }
  }

  const installed = l !== null;
  const valid = problems.length === 0;
  const actions: SkillAction[] = ["edit"];
  if (valid) {
    if (state === "missing" || state === "outdated" || (state === "in-sync" && !installed)) actions.push("install");
    if (state === "drift" || state === "conflict" || state === "foreign-copy") actions.push("overwrite");
  }
  if (installed && (state === "in-sync" || state === "outdated" || state === "drift" || state === "conflict")) {
    actions.push("uninstall");
  }
  if (!installed) actions.push("delete");

  return {
    scope,
    name,
    source: "factory",
    state,
    description: meta?.description ?? null,
    valid,
    problems,
    note,
    inStore: true,
    installed,
    targetPath,
    linkTarget,
    actions,
  };
}

async function foreignRow(scope: SkillScope, entry: TargetEntry, targetDir: string): Promise<SkillRow> {
  const targetPath = path.join(targetDir, entry.name);
  let source: SkillSource = "other";
  let meta: SkillMeta | null = null;
  let note: string | null = null;
  let linkTarget: string | null = null;

  if (entry.kind === "symlink") {
    source = "linked";
    linkTarget = await realpath(targetPath).catch(() => null);
    meta = linkTarget ? await readSkillMeta(targetPath, entry.name) : null;
    note = linkTarget ? "Managed by another tool. The factory leaves it alone" : "A broken link";
  } else if (APP_MANAGED.has(entry.name)) {
    source = "app-managed";
    note = "Managed by the app. The factory never touches it";
  } else if (entry.kind === "dir") {
    meta = await readSkillMeta(targetPath, entry.name);
    if (meta === null) {
      note = "Not a skill (no SKILL.md)";
    } else if (TOOL_MANAGED.has(entry.name)) {
      source = "tool-managed";
      note = "Installed and updated by its own tool. Read-only here";
    } else {
      source = "unmanaged";
    }
  } else {
    note = "Not a skill folder";
  }

  const problems = meta?.problems ?? [];
  const valid = meta !== null && problems.length === 0;
  return {
    scope,
    name: entry.name,
    source,
    state: null,
    description: meta?.description ?? null,
    valid,
    problems,
    note,
    inStore: false,
    installed: false,
    targetPath,
    linkTarget,
    actions: source === "unmanaged" && valid ? ["adopt"] : [],
  };
}

export async function scopeInventory(
  ctx: SkillsContext,
  scope: SkillScope,
  lock?: Record<string, { sha256: string }>,
): Promise<{ info: ScopeInfo; rows: SkillRow[] }> {
  const entriesLock = lock ?? (await readLock(ctx.home));
  const targetDir = await targetDirFor(ctx, scope);
  const storeNames = await listStoreNames(storeDirFor(ctx, scope));
  const entries = targetDir ? await listTargetEntries(targetDir) : [];
  const byName = new Map(entries.map((e) => [e.name, e]));

  const rows: SkillRow[] = [];
  for (const name of storeNames) {
    rows.push(await storeRow(ctx, scope, name, targetDir, byName.get(name), entriesLock));
  }
  if (targetDir) {
    const inStore = new Set(storeNames);
    for (const entry of entries) {
      if (!inStore.has(entry.name)) rows.push(await foreignRow(scope, entry, targetDir));
    }
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));

  return {
    info: {
      scope,
      targetDir,
      note: targetDir ? null : "This machine has no checkout of this project, so its skill folder is unknown",
    },
    rows,
  };
}

/** Everything in the global skill folder and in each registered project's skill folder, plus factory skills not yet installed. */
export async function inventory(ctx: SkillsContext): Promise<Inventory> {
  const lock = await readLock(ctx.home);
  const projects = await listProjects(ctx.home);
  const scopes: SkillScope[] = [GLOBAL_SCOPE, ...projects.map((p) => ({ kind: "project" as const, project: p.name }))];
  const result: Inventory = { scopes: [], rows: [] };
  for (const scope of scopes) {
    const { info, rows } = await scopeInventory(ctx, scope, lock);
    result.scopes.push(info);
    result.rows.push(...rows);
  }
  return result;
}
