import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { type RunResult, runCommand } from "../run-command";

/** The same shape firstmate gives its task ids, so a task id is never anything a path or a ref name could be made to mean. */
const TASK_ID = /^[a-z0-9][a-z0-9-]{1,60}$/;

/** Who the backup commit is by. Set here, so it never depends on the git settings of the machine or of the checkout. */
const IDENTITY = { name: "Software Factory", email: "factory@localhost" };

const SLOW_MS = 10 * 60_000;
const QUICK_MS = 60_000;
/** A patch bigger than this is not written. The git ref still holds everything. */
const PATCH_LIMIT = 256 * 1024 * 1024;

export interface CrashBackup {
  /** The git ref in the worker's repository that keeps everything, for example refs/backup/w-0a1b2c3d-build. */
  ref: string;
  /** The commit the ref points to: the worker's HEAD plus everything that was not committed, untracked files included. */
  commit: string;
  /** What the worker's checkout was on. */
  head: string;
  /** How many files differ from HEAD: changed, added (untracked) and deleted. */
  changed: number;
  /** The folder under the factory home that holds the patch and notes, relative to the home, with forward slashes. */
  dir: string;
  /** The patch file's name inside `dir`, or null when the changes were too big for one. The ref still has them. */
  patch: string | null;
}

/** git, with nothing of the caller's own repository settings leaking in and no way to stop and ask a question. */
async function git(worktree: string, args: string[], extra: NodeJS.ProcessEnv = {}, timeoutMs = QUICK_MS, maxBuffer?: number): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_PREFIX"]) delete env[name];
  return runCommand("git", ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "-c", "commit.gpgsign=false", "-C", worktree, ...args], {
    env: {
      ...env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_AUTHOR_NAME: IDENTITY.name,
      GIT_AUTHOR_EMAIL: IDENTITY.email,
      GIT_COMMITTER_NAME: IDENTITY.name,
      GIT_COMMITTER_EMAIL: IDENTITY.email,
      ...extra,
    },
    timeoutMs,
    ...(maxBuffer === undefined ? {} : { maxBuffer }),
  });
}

async function mustGit(worktree: string, what: string, args: string[], extra?: NodeJS.ProcessEnv, timeoutMs?: number): Promise<string> {
  const res = await git(worktree, args, extra, timeoutMs);
  if (res.code !== 0) {
    const why = res.stderr.trim().split("\n").pop() ?? "";
    throw new FactoryError("mission-failed", `Could not ${what}${why ? `: ${why}` : ""}`);
  }
  return res.stdout.trim();
}

/** The first ref name that is free: refs/backup/<task>, then refs/backup/<task>-2 and on, so an earlier backup is never overwritten. */
async function freeRef(worktree: string, task: string): Promise<string> {
  for (let n = 1; n < 100; n++) {
    const ref = n === 1 ? `refs/backup/${task}` : `refs/backup/${task}-${n}`;
    if ((await git(worktree, ["show-ref", "--verify", "--quiet", ref])).code !== 0) return ref;
  }
  throw new FactoryError("mission-failed", `There are already too many backups of ${task} in its repository`);
}

/** Makes <home>/.local/crash-backups/<date>/<task>, or <task>-2 and on when this day already has one, so nothing is written over an earlier backup. */
async function freshDir(home: FactoryHome, day: string, task: string): Promise<{ abs: string; rel: string }> {
  const parent = home.resolve(".local", "crash-backups", day);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  for (let n = 1; n < 100; n++) {
    const name = n === 1 ? task : `${task}-${n}`;
    try {
      await mkdir(path.join(parent, name), { mode: 0o700 });
      return { abs: path.join(parent, name), rel: `.local/crash-backups/${day}/${name}` };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new FactoryError("mission-failed", `There are already too many backups of ${task} for ${day}`);
}

/**
 * Saves everything in a worker's checkout, before the worker is torn down and the checkout is wiped: the commits on its branch, what it changed
 * and did not commit, the files it added and did not commit, and the files it deleted.
 *
 * The checkout is not touched. Everything is built from a temporary copy of its index, so its own index, its files and its status stay as they are.
 * The result is a commit with the worker's HEAD as its parent, kept under refs/backup/<task> in the repository the checkout belongs to (which
 * outlasts the checkout), and a patch of the same changes, which `git apply` takes, in the factory home next to a note on how to get them back.
 * Files that git ignores are not saved. Throws when anything fails, and then nothing has been stopped yet.
 */
export async function backUpWorktree(opts: { home: FactoryHome; task: string; worktree: string; now?: Date }): Promise<CrashBackup> {
  const { home, task, worktree } = opts;
  if (!TASK_ID.test(task)) throw new FactoryError("mission-failed", `Invalid task id: ${task}`);
  if (!path.isAbsolute(worktree) || !(await stat(worktree).then((s) => s.isDirectory(), () => false))) {
    throw new FactoryError("mission-failed", "The worker's checkout is not on this machine any more, so there is nothing to save");
  }

  const head = await mustGit(worktree, "read the worker's HEAD", ["rev-parse", "--verify", "HEAD^{commit}"]);
  const branch = (await git(worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim() || "(detached)";
  // Relative to the checkout when git says so, so it is resolved against it.
  const realIndex = path.resolve(worktree, await mustGit(worktree, "find the worker's index", ["rev-parse", "--git-path", "index"]));

  const scratch = await mkdtemp(path.join(os.tmpdir(), "sf-backup-"));
  try {
    const index = path.join(scratch, "index");
    // Starting from a copy of the real index keeps files that are tracked and also ignored, and files that were force-added, in the saved tree.
    await copyFile(realIndex, index).catch(async () => {
      await mustGit(worktree, "read the worker's files into a temporary index", ["read-tree", "HEAD"], { GIT_INDEX_FILE: index });
    });
    const temp = { GIT_INDEX_FILE: index };
    await mustGit(worktree, "list the worker's changes", ["add", "-A"], temp, SLOW_MS);
    const tree = await mustGit(worktree, "save the worker's changes", ["write-tree"], temp);
    const message = `Backup of ${task} before it was restarted`;
    const commit = await mustGit(worktree, "save the worker's changes", ["commit-tree", tree, "-p", head, "-m", message], temp);

    const ref = await freeRef(worktree, task);
    // The empty old value means the ref must not exist yet, so a backup made at the same moment is never replaced.
    await mustGit(worktree, "keep the worker's changes under a ref", ["update-ref", "-m", message, ref, commit, ""]);

    const names = await mustGit(worktree, "list what the worker changed", ["diff", "--name-status", "--no-renames", "--no-ext-diff", head, commit]);
    const changed = names === "" ? 0 : names.split("\n").length;
    const patch = await git(worktree, ["diff", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", head, commit], {}, SLOW_MS, PATCH_LIMIT);
    const patchOk = patch.code === 0;
    // A patch that is too big, or cannot be made, is not an error: the ref has everything. Anything else that went wrong with it is.
    if (!patchOk && !/maxBuffer/.test(patch.stderr)) {
      throw new FactoryError("mission-failed", `Could not write the patch of the worker's changes: ${patch.stderr.trim().split("\n").pop() ?? ""}`);
    }

    const day = (opts.now ?? new Date()).toISOString().slice(0, 10);
    const dir = await freshDir(home, day, task);
    const write = (name: string, text: string) => writeFile(path.join(dir.abs, name), text, { mode: 0o600 });
    if (patchOk) await write("uncommitted.patch", patch.stdout);
    await write("changes.txt", names === "" ? "No file differs from HEAD.\n" : `${names}\n`);
    await write("head.txt", `${head}\n`);
    await write(
      "restore.txt",
      [
        `Saved by the Software Factory before it restarted ${task}.`,
        `Checkout: ${worktree}`,
        `Branch: ${branch}`,
        `HEAD when it was saved: ${head}`,
        `Everything, with the files that were not committed: ${commit} (git ref ${ref})`,
        "",
        "To see what was saved:",
        `  git -C "${worktree}" diff ${head} ${ref}`,
        "To get the uncommitted changes back onto the same HEAD in a clean checkout:",
        `  git -C "<checkout>" checkout ${head} && git -C "<checkout>" apply "${dir.abs}/uncommitted.patch"`,
        "or:",
        `  git -C "<checkout>" checkout ${ref} -- .`,
        patchOk ? "" : "The changes were too big for a patch file. Use the ref.",
        "",
      ].join("\n"),
    );
    return { ref, commit, head, changed, dir: dir.rel, patch: patchOk ? "uncommitted.patch" : null };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** What the item's log says about a backup, in words the factory wrote. */
export function backupNote(task: string, b: CrashBackup): string {
  const saved =
    b.changed === 0
      ? "It had no unsaved changes, and its commits are kept"
      : `Its ${b.changed === 1 ? "1 unsaved file" : `${b.changed} unsaved files`} (changed, added or deleted) and its commits are kept`;
  return `Restarted the worker (${task}) because its terminal was gone. ${saved} as git ref ${b.ref} in its repository${b.patch ? ` and as a patch in ${b.dir}` : `, and notes are in ${b.dir}`}`;
}
