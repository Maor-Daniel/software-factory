import { execFile } from "node:child_process";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { FactoryError } from "../../errors";
import type { FactoryHome } from "../../home";
import { FIRSTMATE_PINNED, FIRSTMATE_REPO, firstmateRoot, isVerifiedCommit } from "./runner";

const execFileP = promisify(execFile);

async function git(args: string[], cwd?: string): Promise<string> {
  try {
    const { stdout } = await execFileP("git", args, { cwd, timeout: 300_000, windowsHide: true });
    return stdout.trim();
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim().split("\n").pop() ?? (err as Error).message;
    throw new FactoryError("mission-failed", `git ${args[0]} failed: ${stderr}`);
  }
}

export interface FirstmateInstallResult {
  root: string;
  commit: string;
  /** False when firstmate was already there and nothing was fetched. */
  installed: boolean;
  /** HEAD is the commit the adapter contract was verified against. An existing clone at another commit is accepted but flagged. */
  atVerifiedCommit: boolean;
}

/**
 * Put firstmate where the factory looks for it, at the commit the adapter contract was verified against.
 * This is a deliberate, user-run step. firstmate is third-party code that the factory will execute, so it is never fetched implicitly.
 *
 * The target can be a folder the user chose ($FACTORY_FIRSTMATE_DIR), so this only ever removes what it created itself:
 * it refuses a file or a non-empty folder that is not a git checkout, and after a failed clone it removes the folder only if it
 * made it, or just the clone's leftovers if the folder was an empty one the user had made.
 */
export async function installFirstmate(
  home: FactoryHome,
  opts: { repo?: string; ref?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<FirstmateInstallResult> {
  const root = firstmateRoot(home, opts.env);
  const repo = opts.repo ?? FIRSTMATE_REPO;
  const ref = opts.ref ?? FIRSTMATE_PINNED;

  const describe = async (installed: boolean): Promise<FirstmateInstallResult> => ({
    root,
    commit: await git(["rev-parse", "--short", "HEAD"], root),
    installed,
    atVerifiedCommit: isVerifiedCommit(await git(["rev-parse", "HEAD"], root)),
  });

  if (await stat(path.join(root, ".git")).then(() => true, () => false)) return describe(false);

  const existing = await stat(root).catch(() => null);
  if (existing && !existing.isDirectory()) {
    throw new FactoryError("mission-failed", `${root} exists and is not a folder, so firstmate cannot be installed there`);
  }
  if (existing && (await readdir(root)).length > 0) {
    throw new FactoryError(
      "mission-failed",
      `${root} is not empty and is not a git checkout, so the factory will not install into it. Point FACTORY_FIRSTMATE_DIR at an empty folder or at an existing firstmate clone`,
    );
  }

  await mkdir(path.dirname(root), { recursive: true });
  try {
    await git(["clone", "--quiet", "--", repo, root]);
    await git(["checkout", "--quiet", "--detach", ref], root);
  } catch (err) {
    if (existing) {
      for (const name of await readdir(root).catch(() => [] as string[])) {
        await rm(path.join(root, name), { recursive: true, force: true });
      }
    } else {
      await rm(root, { recursive: true, force: true });
    }
    throw err;
  }
  return describe(true);
}
