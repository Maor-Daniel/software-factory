import { randomBytes } from "node:crypto";
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";
import { listProjects } from "../projects";
import { scanFile } from "../secrets";
import { type SkillScope, type SkillsContext, assertSkillName, storeDirFor } from "./scope";
import { type TreeFile, copyTree, hashFiles, listTree } from "./tree";

export const suffix = () => randomBytes(4).toString("hex");

export async function lstatOrNull(p: string) {
  try {
    return await lstat(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function assertProject(ctx: SkillsContext, scope: SkillScope): Promise<void> {
  if (scope.kind === "global") return;
  const known = (await listProjects(ctx.home)).some((p) => p.name === scope.project);
  if (!known) throw new FactoryError("project-invalid", `Unknown project: ${scope.project}`);
}

/**
 * Copy a skill folder into the factory's store, under `name`, and return its hash and files.
 * The folder is read through listTree, which refuses a symlink or a special file anywhere in it, and a secret in any file stops the copy,
 * because one that reached the factory would make every later export fail. The copy is made beside the target and renamed into place,
 * and it is checked against the hash of what was read, so a folder that changed while it was being copied is not kept.
 */
export async function copyIntoStore(ctx: SkillsContext, scope: SkillScope, name: string, sourcePath: string): Promise<{ hash: string; files: TreeFile[] }> {
  // Whoever calls this, a name that is not a plain folder name never gets as far as a path.
  assertSkillName(name);
  const storeRoot = storeDirFor(ctx, scope);
  const storePath = path.join(storeRoot, name);
  if (await lstatOrNull(storePath)) throw new FactoryError("skill-exists", `The factory already has a skill named ${name}`);

  const files = await listTree(sourcePath);
  const hash = hashFiles(files);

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
  return { hash, files };
}
