import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import { listProjects } from "../projects";
import { scanFile } from "../secrets";
import { APP_MANAGED, type SkillRow, type SyncState, TOOL_MANAGED, readSkillMeta, scopeInventory, syncState } from "./inventory";
import { clearLock, lockKey, readLock, setLock } from "./lock";
import { MAX_SKILL_MD_BYTES, parseSkillMd } from "./skill-md";
import { type SkillScope, type SkillsContext, assertSkillName, storeDirFor, targetDirFor } from "./scope";
import { type FileChange, type TreeFile, copyTree, diffFiles, hashFiles, listTree } from "./tree";

export interface InstallPlan {
  action: "create" | "update" | "overwrite" | "noop" | "blocked";
  state: SyncState;
  /** Why the plan is blocked, or why confirmation is needed. */
  reason: string | null;
  targetPath: string | null;
  /** What installing would do to the folder, file by file. */
  changes: FileChange[];
}

export interface FilePatch {
  path: string;
  change: FileChange["change"];
  /** Unified diff from the installed copy to the factory copy; null for binary or very large files. */
  patch: string | null;
}

export interface SkillDetail {
  row: SkillRow;
  skillMd: string | null;
  files: TreeFile[];
  plan: InstallPlan | null;
  diffs: FilePatch[];
}

const suffix = () => randomBytes(4).toString("hex");

async function lstatOrNull(p: string) {
  try {
    return await lstat(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function assertProject(ctx: SkillsContext, scope: SkillScope): Promise<void> {
  if (scope.kind === "global") return;
  const known = (await listProjects(ctx.home)).some((p) => p.name === scope.project);
  if (!known) throw new FactoryError("project-invalid", `Unknown project: ${scope.project}`);
}

/** The factory's copy of a skill, validated and hashed. */
async function requireStoreSkill(ctx: SkillsContext, scope: SkillScope, name: string) {
  assertSkillName(name);
  await assertProject(ctx, scope);
  const storePath = path.join(storeDirFor(ctx, scope), name);
  const info = await lstatOrNull(storePath);
  if (!info?.isDirectory()) throw new FactoryError("skill-not-found", `No skill named ${name} in the factory`);
  const meta = await readSkillMeta(storePath, name);
  const problems = meta?.problems ?? ["SKILL.md is missing"];
  if (problems.length > 0) throw new FactoryError("skill-invalid", `${name}: ${problems.join("; ")}`);
  const files = await listTree(storePath);
  return { storePath, files, hash: hashFiles(files) };
}

function blocked(reason: string, state: SyncState, targetPath: string | null): InstallPlan {
  return { action: "blocked", state, reason, targetPath, changes: [] };
}

/** Work out what installing a factory skill would do, without touching anything. */
export async function planInstall(ctx: SkillsContext, scope: SkillScope, name: string): Promise<InstallPlan> {
  const store = await requireStoreSkill(ctx, scope, name);
  const targetDir = await targetDirFor(ctx, scope);
  if (!targetDir) return blocked("This machine has no checkout of the project", "no-target", null);
  const targetPath = path.join(targetDir, name);

  if (scope.kind === "project") {
    const checkout = path.dirname(path.dirname(targetDir));
    const info = await stat(checkout).catch(() => null);
    if (!info?.isDirectory()) return blocked("The project's checkout folder does not exist", "blocked", targetPath);
  }

  const info = await lstatOrNull(targetPath);
  if (!info) {
    return {
      action: "create",
      state: "missing",
      reason: null,
      targetPath,
      changes: store.files.map((f) => ({ path: f.path, change: "add" as const })),
    };
  }
  if (info.isSymbolicLink()) {
    return blocked("A symlink is in the way. Another tool manages it, so the factory will not write through it", "blocked", targetPath);
  }
  if (!info.isDirectory()) return blocked("Something that is not a folder is in the way", "blocked", targetPath);

  let installed: TreeFile[];
  try {
    installed = await listTree(targetPath);
  } catch (err) {
    if (err instanceof FactoryError) return blocked(`The installed copy ${err.message}`, "blocked", targetPath);
    throw err;
  }

  const lastWritten = (await readLock(ctx.home))[lockKey(scope, name)]?.sha256 ?? null;
  const state = syncState(store.hash, hashFiles(installed), lastWritten);
  const changes = diffFiles(installed, store.files);
  if (state === "in-sync") return { action: "noop", state, reason: null, targetPath, changes };
  if (state === "outdated") return { action: "update", state, reason: null, targetPath, changes };

  const reason =
    state === "drift"
      ? "The installed copy was edited outside the factory. Installing replaces those edits"
      : state === "conflict"
        ? "The installed copy and the factory copy both changed. Installing replaces the installed copy"
        : "A different folder with this name is already installed and the factory did not write it. Installing replaces it";
  return { action: "overwrite", state, reason, targetPath, changes };
}

export interface InstallResult {
  plan: InstallPlan;
  /** False when the folder already matched and only the install record was refreshed. */
  written: boolean;
}

/**
 * Copy a factory skill into its skill folder.
 * Anything the factory did not write itself (or that was edited since) is only replaced when the caller passes `overwrite`, after showing the user `planInstall`.
 */
export async function installSkill(
  ctx: SkillsContext,
  scope: SkillScope,
  name: string,
  opts: { overwrite?: boolean } = {},
): Promise<InstallResult> {
  const plan = await planInstall(ctx, scope, name);
  if (plan.action === "blocked") throw new FactoryError("skill-blocked", plan.reason ?? "Cannot install");
  if (plan.action === "overwrite" && !opts.overwrite) {
    throw new FactoryError("skill-conflict", plan.reason ?? "Installing would replace changes that are not in the factory");
  }

  const store = await requireStoreSkill(ctx, scope, name);
  if (plan.action === "noop") {
    await setLock(ctx.home, scope, name, store.hash);
    return { plan, written: false };
  }

  const targetPath = plan.targetPath as string;
  const parent = path.dirname(targetPath);
  await mkdir(parent, { recursive: true });

  const fresh = path.join(parent, `.${name}.factory-new-${suffix()}`);
  try {
    await copyTree(store.storePath, fresh, store.files);
    if (hashFiles(await listTree(fresh)) !== store.hash) {
      throw new FactoryError("skill-unsafe", `${name} changed while it was being copied. Try again`);
    }
  } catch (err) {
    await rm(fresh, { recursive: true, force: true });
    throw err;
  }

  let backup: string | null = null;
  if (plan.action !== "create") {
    backup = path.join(parent, `.${name}.factory-old-${suffix()}`);
    await rename(targetPath, backup);
  }
  try {
    await rename(fresh, targetPath);
  } catch (err) {
    if (backup) await rename(backup, targetPath);
    await rm(fresh, { recursive: true, force: true });
    throw err;
  }
  if (backup) await rm(backup, { recursive: true, force: true });

  await setLock(ctx.home, scope, name, store.hash);
  return { plan, written: true };
}

/** Remove a skill the factory installed. The factory's own copy stays. */
export async function uninstallSkill(
  ctx: SkillsContext,
  scope: SkillScope,
  name: string,
  opts: { force?: boolean } = {},
): Promise<{ removed: boolean }> {
  assertSkillName(name);
  await assertProject(ctx, scope);
  const targetDir = await targetDirFor(ctx, scope);
  if (!targetDir) throw new FactoryError("skill-blocked", "This machine has no checkout of the project");
  const targetPath = path.join(targetDir, name);

  const info = await lstatOrNull(targetPath);
  const lastWritten = (await readLock(ctx.home))[lockKey(scope, name)]?.sha256 ?? null;
  if (!info) {
    await clearLock(ctx.home, scope, name);
    return { removed: false };
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new FactoryError("skill-blocked", "That is not a folder the factory installed");
  }
  if (lastWritten === null) {
    throw new FactoryError("skill-blocked", "The factory did not install this folder, so it will not remove it");
  }
  const current = hashFiles(await listTree(targetPath));
  if (current !== lastWritten && !opts.force) {
    throw new FactoryError("skill-conflict", "The installed copy was edited outside the factory. Removing it loses those edits");
  }
  await rm(targetPath, { recursive: true });
  await clearLock(ctx.home, scope, name);
  return { removed: true };
}

/** Copy a skill that already sits in a skill folder into the factory so it can be managed. The folder itself is not changed. */
export async function adoptSkill(
  ctx: SkillsContext,
  scope: SkillScope,
  name: string,
): Promise<{ name: string; sha256: string }> {
  assertSkillName(name);
  await assertProject(ctx, scope);
  if (TOOL_MANAGED.has(name) || APP_MANAGED.has(name)) {
    throw new FactoryError("skill-blocked", `${name} is managed by something else and cannot be adopted`);
  }
  const targetDir = await targetDirFor(ctx, scope);
  if (!targetDir) throw new FactoryError("skill-blocked", "This machine has no checkout of the project");
  const sourcePath = path.join(targetDir, name);

  const info = await lstatOrNull(sourcePath);
  if (!info) throw new FactoryError("skill-not-found", `No folder named ${name} in the skill folder`);
  if (info.isSymbolicLink()) {
    throw new FactoryError("skill-blocked", `${name} is a symlink managed by another tool. The factory leaves it alone`);
  }
  if (!info.isDirectory()) throw new FactoryError("skill-blocked", `${name} is not a folder`);

  const storeRoot = storeDirFor(ctx, scope);
  const storePath = path.join(storeRoot, name);
  if (await lstatOrNull(storePath)) throw new FactoryError("skill-exists", `The factory already has a skill named ${name}`);

  const meta = await readSkillMeta(sourcePath, name);
  if (meta === null) throw new FactoryError("skill-invalid", `${name} has no SKILL.md`);
  if (meta.problems.length > 0) throw new FactoryError("skill-invalid", `${name}: ${meta.problems.join("; ")}`);

  const files = await listTree(sourcePath);
  const hash = hashFiles(files);

  // A secret copied into the factory would make every later export fail, so refuse it here.
  const findings: string[] = [];
  for (const f of files) {
    for (const hit of await scanFile(path.join(sourcePath, ...f.path.split("/")))) {
      findings.push(`${f.path}:${hit.line} (${hit.rule})`);
    }
  }
  if (findings.length > 0) {
    throw new FactoryError("skill-invalid", `${name} appears to contain secrets: ${findings.join(", ")}. Remove them first`);
  }

  await mkdir(storeRoot, { recursive: true });
  const staging = path.join(storeRoot, `.${name}.adopt-${suffix()}`);
  try {
    await copyTree(sourcePath, staging, files);
    if (hashFiles(await listTree(staging)) !== hash) {
      throw new FactoryError("skill-unsafe", `${name} changed while it was being copied. Try again`);
    }
    await rename(staging, storePath);
  } catch (err) {
    await rm(staging, { recursive: true, force: true });
    throw err;
  }
  await setLock(ctx.home, scope, name, hash);
  return { name, sha256: hash };
}

/** Delete the factory's copy of a skill. Refused while it is installed; uninstall it first. */
export async function deleteSkill(ctx: SkillsContext, scope: SkillScope, name: string): Promise<void> {
  assertSkillName(name);
  await assertProject(ctx, scope);
  const storePath = path.join(storeDirFor(ctx, scope), name);
  if (!(await lstatOrNull(storePath))) throw new FactoryError("skill-not-found", `No skill named ${name} in the factory`);
  if ((await readLock(ctx.home))[lockKey(scope, name)]) {
    throw new FactoryError("skill-conflict", `${name} is installed. Uninstall it before deleting the factory copy`);
  }
  await rm(storePath, { recursive: true });
}

/** Replace SKILL.md of a factory skill after checking its frontmatter. */
export async function saveSkillMd(ctx: SkillsContext, scope: SkillScope, name: string, content: string): Promise<void> {
  assertSkillName(name);
  await assertProject(ctx, scope);
  const storePath = path.join(storeDirFor(ctx, scope), name);
  if (!(await lstatOrNull(storePath))?.isDirectory()) {
    throw new FactoryError("skill-not-found", `No skill named ${name} in the factory`);
  }
  if (Buffer.byteLength(content) > MAX_SKILL_MD_BYTES) {
    throw new FactoryError("skill-invalid", `SKILL.md is larger than ${MAX_SKILL_MD_BYTES / 1024} KiB`);
  }
  const { problems } = parseSkillMd(content, name);
  if (problems.length > 0) throw new FactoryError("skill-invalid", problems.join("; "));
  await atomicWrite(path.join(storePath, "SKILL.md"), content);
}

const MAX_PATCH_BYTES = 100 * 1024;

async function readText(file: string, max: number): Promise<string | null> {
  try {
    const buf = await readFile(file);
    if (buf.length > max || buf.subarray(0, 8192).includes(0)) return null;
    return buf.toString("utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "";
    throw err;
  }
}

/** Everything the skill screen shows for one skill: its row, SKILL.md, files and what installing would change. */
export async function getSkillDetail(ctx: SkillsContext, scope: SkillScope, name: string): Promise<SkillDetail> {
  assertSkillName(name);
  await assertProject(ctx, scope);
  const { rows } = await scopeInventory(ctx, scope);
  const row = rows.find((r) => r.name === name);
  if (!row) throw new FactoryError("skill-not-found", `No skill named ${name}`);

  if (!row.inStore) {
    let files: TreeFile[] = [];
    if (row.targetPath && row.source !== "app-managed") {
      try {
        files = await listTree(row.targetPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (!(err instanceof FactoryError) && code !== "ENOENT" && code !== "ENOTDIR") throw err;
      }
    }
    const skillMd = row.targetPath ? await readText(path.join(row.targetPath, "SKILL.md"), MAX_SKILL_MD_BYTES) : null;
    return { row, skillMd: skillMd === "" ? null : skillMd, files, plan: null, diffs: [] };
  }

  const storePath = path.join(storeDirFor(ctx, scope), name);
  let files: TreeFile[] = [];
  try {
    files = await listTree(storePath);
  } catch (err) {
    if (!(err instanceof FactoryError)) throw err;
  }
  const skillMd = await readText(path.join(storePath, "SKILL.md"), MAX_SKILL_MD_BYTES);

  let plan: InstallPlan | null = null;
  try {
    plan = await planInstall(ctx, scope, name);
  } catch (err) {
    if (!(err instanceof FactoryError)) throw err;
  }

  const diffs: FilePatch[] = [];
  if (plan && plan.targetPath && plan.state !== "missing" && plan.state !== "blocked" && plan.state !== "no-target") {
    for (const change of plan.changes) {
      const installed = await readText(path.join(plan.targetPath, ...change.path.split("/")), MAX_PATCH_BYTES);
      const factory = await readText(path.join(storePath, ...change.path.split("/")), MAX_PATCH_BYTES);
      diffs.push({
        ...change,
        patch:
          installed === null || factory === null
            ? null
            : createTwoFilesPatch(`installed/${change.path}`, `factory/${change.path}`, installed, factory, undefined, undefined, {
                context: 3,
              }),
      });
    }
  }
  return { row, skillMd: skillMd === "" ? null : skillMd, files, plan, diffs };
}
