import { execFile } from "node:child_process";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { FactoryError } from "../../errors";
import type { FactoryHome } from "../../home";
import { FIRSTMATE_PINNED, FIRSTMATE_REPO, firstmateRoot } from "./runner";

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
}

/**
 * Put firstmate where the factory looks for it, at the commit the adapter contract was verified against.
 * This is a deliberate, user-run step. firstmate is third-party code that the factory will execute, so it is never fetched implicitly.
 */
export async function installFirstmate(
  home: FactoryHome,
  opts: { repo?: string; ref?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<FirstmateInstallResult> {
  const root = firstmateRoot(home, opts.env);
  const repo = opts.repo ?? FIRSTMATE_REPO;
  const ref = opts.ref ?? FIRSTMATE_PINNED;

  if (await stat(path.join(root, ".git")).then(() => true, () => false)) {
    return { root, commit: await git(["rev-parse", "--short", "HEAD"], root), installed: false };
  }

  await mkdir(path.dirname(root), { recursive: true });
  try {
    await git(["clone", "--quiet", "--", repo, root]);
    await git(["checkout", "--quiet", "--detach", ref], root);
  } catch (err) {
    await rm(root, { recursive: true, force: true });
    throw err;
  }
  return { root, commit: await git(["rev-parse", "--short", "HEAD"], root), installed: true };
}
