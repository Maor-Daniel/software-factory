import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type CrashBackup, FactoryHome, backUpWorktree, backupNote } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const IDENT = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...IDENT, "-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}
const sha = (buf: Buffer | string) => createHash("sha256").update(buf).digest("hex");

/** Runs with some environment variables set (undefined removes one), and puts each back as it was. `process.env` itself is never replaced, because only the real one reaches the programs the code starts. */
async function withEnv<T>(changes: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(changes).map((k) => [k, process.env[k]]));
  const set = (vars: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  set(changes);
  try {
    return await run();
  } finally {
    set(before);
  }
}

const TASK = "w-0a1b2c3d-build";
const BINARY = Buffer.from([0, 1, 2, 3, 255, 254, 0, 128, 10, 13, 0]);
const BINARY_AFTER = Buffer.from([9, 9, 0, 0, 255, 1, 2, 3, 4, 5, 0, 0, 7]);

/** A project clone with a commit, and a second checkout of it the way treehouse hands one out: a linked worktree on a branch of its own. */
async function slot() {
  const base = await tempDir("sf-backup-");
  const clone = path.join(base, "clone");
  await mkdir(clone);
  git(clone, "init", "-q", "-b", "main");
  await writeFile(path.join(clone, ".gitignore"), "*.log\nbuild/\n");
  await writeFile(path.join(clone, "a.txt"), "alpha\n");
  await writeFile(path.join(clone, "b.txt"), "bravo\n");
  await writeFile(path.join(clone, "gone.txt"), "to be deleted\n");
  await writeFile(path.join(clone, "bin.dat"), BINARY);
  await mkdir(path.join(clone, "sub"));
  await writeFile(path.join(clone, "sub", "d.txt"), "delta\n");
  git(clone, "add", "-A");
  git(clone, "commit", "-q", "-m", "first");
  const worktree = path.join(base, "treehouse", "1", "project");
  git(clone, "worktree", "add", "-q", "-b", `fm/${TASK}`, worktree);
  const home = await FactoryHome.init(path.join(base, "home"));
  return { base, clone, worktree, home };
}

/** Everything about a checkout that a backup must leave alone: its files, its status, its index and the refs of the branch it is on. */
async function fingerprint(worktree: string, branch = true): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else files[path.relative(worktree, abs)] = sha(await readFile(abs));
    }
  };
  await walk(worktree);
  const index = git(worktree, "rev-parse", "--git-path", "index");
  return {
    ...files,
    "::status": git(worktree, "status", "--porcelain=v1", "-uall"),
    "::index": sha(await readFile(path.resolve(worktree, index))),
    "::head": git(worktree, "rev-parse", "HEAD"),
    ...(branch ? { "::branch": git(worktree, "rev-parse", `refs/heads/fm/${TASK}`) } : {}),
  };
}

/** The work a worker leaves behind when it dies: edited, staged, deleted, added and binary files, and one that git ignores. */
async function leaveWork(worktree: string) {
  await writeFile(path.join(worktree, "a.txt"), "alpha, edited\n");
  await writeFile(path.join(worktree, "b.txt"), "bravo, staged\n");
  git(worktree, "add", "b.txt");
  await writeFile(path.join(worktree, "b.txt"), "bravo, staged and then edited again\n");
  await rm(path.join(worktree, "gone.txt"));
  await writeFile(path.join(worktree, "bin.dat"), BINARY_AFTER);
  await writeFile(path.join(worktree, "new.txt"), "brand new\n");
  await mkdir(path.join(worktree, "sub", "new dir"), { recursive: true });
  await writeFile(path.join(worktree, "sub", "new dir", "café.txt"), "untracked, in a folder, with an accent in its name\n");
  await writeFile(path.join(worktree, "debug.log"), "ignored\n");
  await mkdir(path.join(worktree, "build"));
  await writeFile(path.join(worktree, "build", "out.js"), "ignored output\n");
}

describe("backing up a worker's checkout", () => {
  it("saves edited, staged, deleted, untracked and binary files without touching the checkout", async () => {
    const { worktree, home } = await slot();
    await leaveWork(worktree);
    const before = await fingerprint(worktree);

    const backup = await backUpWorktree({ home, task: TASK, worktree, now: new Date("2026-11-30T10:00:00Z") });

    // The checkout is exactly as it was: files, status (staged, unstaged, untracked), index bytes, HEAD and branch.
    expect(await fingerprint(worktree)).toEqual(before);
    expect(backup.ref).toBe(`refs/backup/${TASK}`);
    expect(backup.head).toBe(git(worktree, "rev-parse", "HEAD"));
    expect(backup.changed).toBe(6);

    // The ref holds a commit on top of HEAD whose tree is the checkout as it was, ignored files left out.
    expect(git(worktree, "rev-parse", backup.ref)).toBe(backup.commit);
    expect(git(worktree, "rev-parse", `${backup.commit}^`)).toBe(backup.head);
    const read = (file: string) => git(worktree, "show", `${backup.ref}:${file}`);
    expect(read("a.txt")).toBe("alpha, edited");
    expect(read("b.txt")).toBe("bravo, staged and then edited again");
    expect(read("new.txt")).toBe("brand new");
    expect(read("sub/new dir/café.txt")).toBe("untracked, in a folder, with an accent in its name");
    expect(git(worktree, "ls-tree", "-r", "--name-only", backup.ref).split("\n")).not.toContain("gone.txt");
    expect(git(worktree, "ls-tree", "-r", "--name-only", backup.ref)).not.toMatch(/debug\.log|build\/out\.js/);
    expect(execFileSync("git", ["-C", worktree, "show", `${backup.ref}:bin.dat`])).toEqual(BINARY_AFTER);

    // What the saved tree differs by is what is listed: M, A and D.
    const dir = path.join(home.root, backup.dir);
    expect(backup.dir).toBe(`.local/crash-backups/2026-11-30/${TASK}`);
    const changes = (await readFile(path.join(dir, "changes.txt"), "utf8")).trim().split("\n").sort();
    expect(changes).toEqual(["A\tnew.txt", "A\tsub/new dir/café.txt", "D\tgone.txt", "M\ta.txt", "M\tb.txt", "M\tbin.dat"]);
    expect((await readFile(path.join(dir, "head.txt"), "utf8")).trim()).toBe(backup.head);
    expect(await readFile(path.join(dir, "restore.txt"), "utf8")).toContain(`git ref ${backup.ref}`);
  });

  it("writes a patch that rebuilds the checkout from its HEAD, deleted and untracked files and binary content included", async () => {
    const { base, clone, worktree, home } = await slot();
    await leaveWork(worktree);
    const backup = await backUpWorktree({ home, task: TASK, worktree });
    expect(backup.patch).toBe("uncommitted.patch");

    const fresh = path.join(base, "fresh");
    git(base, "clone", "-q", clone, fresh);
    git(fresh, "checkout", "-q", "--detach", backup.head);
    git(fresh, "apply", "--index", path.join(home.root, backup.dir, "uncommitted.patch"));

    const want = await fingerprint(worktree);
    const got = await fingerprint(fresh, false);
    for (const [file, hash] of Object.entries(want)) {
      if (file.startsWith("::") || /^(?:debug\.log|build[\\/])/.test(file)) continue; // ignored files are not saved
      expect(got[file], file).toBe(hash);
    }
    expect(Object.keys(got).filter((f) => !f.startsWith("::")).sort()).toEqual(Object.keys(want).filter((f) => !f.startsWith("::") && !/^(?:debug\.log|build[\\/])/.test(f)).sort());
  });

  it("keeps the work in the repository after the checkout is wiped, and it can be got back", async () => {
    const { worktree, home, clone } = await slot();
    await leaveWork(worktree);
    const backup = await backUpWorktree({ home, task: TASK, worktree });

    // What returning the slot to the pool does.
    git(worktree, "reset", "-q", "--hard", "main");
    git(worktree, "clean", "-q", "-fdx");
    expect(await readFile(path.join(worktree, "a.txt"), "utf8")).toBe("alpha\n");
    // The ref belongs to the repository, which the checkout is only a view of.
    expect(git(clone, "rev-parse", backup.ref)).toBe(backup.commit);

    git(worktree, "checkout", "-q", backup.ref, "--", ".");
    expect(await readFile(path.join(worktree, "a.txt"), "utf8")).toBe("alpha, edited\n");
    expect(await readFile(path.join(worktree, "new.txt"), "utf8")).toBe("brand new\n");
    expect(await readFile(path.join(worktree, "bin.dat"))).toEqual(BINARY_AFTER);
  });

  it("keeps the commits on the worker's branch too", async () => {
    const { worktree, home, clone } = await slot();
    await writeFile(path.join(worktree, "committed.txt"), "done and committed\n");
    git(worktree, "add", "-A");
    git(worktree, "commit", "-q", "-m", "the work");
    const committed = git(worktree, "rev-parse", "HEAD");
    await writeFile(path.join(worktree, "after.txt"), "not yet\n");

    const backup = await backUpWorktree({ home, task: TASK, worktree });
    expect(backup.head).toBe(committed);
    expect(backup.changed).toBe(1);
    // The branch can be deleted, as a teardown does, and its commit is still reachable.
    git(worktree, "checkout", "-q", "--detach", "main");
    git(clone, "branch", "-D", `fm/${TASK}`);
    git(clone, "merge-base", "--is-ancestor", committed, backup.ref); // throws unless it is
    expect(git(clone, "show", `${backup.ref}:committed.txt`)).toBe("done and committed");
  });

  it("makes a ref and a folder for a checkout with nothing unsaved too, and says so", async () => {
    const { worktree, home } = await slot();
    const backup = await backUpWorktree({ home, task: TASK, worktree });
    expect(backup.changed).toBe(0);
    expect(git(worktree, "rev-parse", backup.ref)).toBeTruthy();
    expect(await readFile(path.join(home.root, backup.dir, "changes.txt"), "utf8")).toContain("No file differs");
    expect((await readFile(path.join(home.root, backup.dir, "uncommitted.patch"), "utf8")).length).toBe(0);
    expect(backupNote(TASK, backup)).toContain("It had no unsaved changes");
  });

  it("never overwrites an earlier backup of the same task", async () => {
    const { worktree, home } = await slot();
    await writeFile(path.join(worktree, "first.txt"), "one\n");
    const one = await backUpWorktree({ home, task: TASK, worktree, now: new Date("2026-11-30T10:00:00Z") });
    await writeFile(path.join(worktree, "second.txt"), "two\n");
    const two = await backUpWorktree({ home, task: TASK, worktree, now: new Date("2026-11-30T11:00:00Z") });
    await rm(path.join(worktree, "first.txt"));
    await rm(path.join(worktree, "second.txt"));
    const three = await backUpWorktree({ home, task: TASK, worktree, now: new Date("2026-12-01T09:00:00Z") });

    expect([one.ref, two.ref, three.ref]).toEqual([`refs/backup/${TASK}`, `refs/backup/${TASK}-2`, `refs/backup/${TASK}-3`]);
    expect(new Set([one.commit, two.commit, three.commit]).size).toBe(3);
    expect(git(worktree, "show", `${one.ref}:first.txt`)).toBe("one");
    expect(git(worktree, "ls-tree", "--name-only", one.ref)).not.toContain("second.txt");
    expect([one.dir, two.dir, three.dir]).toEqual([`.local/crash-backups/2026-11-30/${TASK}`, `.local/crash-backups/2026-11-30/${TASK}-2`, `.local/crash-backups/2026-12-01/${TASK}`]);
    expect(await readFile(path.join(home.root, one.dir, "changes.txt"), "utf8")).toContain("first.txt");
    expect(await readFile(path.join(home.root, two.dir, "changes.txt"), "utf8")).toContain("second.txt");
  });

  it("keeps files that are tracked and also ignored, and files that were force-added", async () => {
    const { worktree, home } = await slot();
    await writeFile(path.join(worktree, "kept.log"), "tracked despite the ignore rule\n");
    git(worktree, "add", "-f", "kept.log");
    git(worktree, "commit", "-q", "-m", "force");
    await writeFile(path.join(worktree, "kept.log"), "tracked, ignored, and edited\n");
    await writeFile(path.join(worktree, "forced.log"), "staged only, ignored\n");
    git(worktree, "add", "-f", "forced.log");

    const backup = await backUpWorktree({ home, task: TASK, worktree });
    expect(git(worktree, "show", `${backup.ref}:kept.log`)).toBe("tracked, ignored, and edited");
    expect(git(worktree, "show", `${backup.ref}:forced.log`)).toBe("staged only, ignored");
    expect((await readFile(path.join(home.root, backup.dir, "changes.txt"), "utf8")).trim().split("\n").sort()).toEqual(["A\tforced.log", "M\tkept.log"]);
  });

  it("works with no git identity configured anywhere, and with signing turned on in the checkout", async () => {
    const { worktree, home, base } = await slot();
    git(worktree, "config", "commit.gpgsign", "true");
    git(worktree, "config", "gpg.program", "/bin/false");
    await writeFile(path.join(worktree, "x.txt"), "x\n");
    // No global or system settings, no home folder to find any in, and no identity in the environment.
    const none = { HOME: base, XDG_CONFIG_HOME: base, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", EMAIL: "", GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined };
    const backup = await withEnv(none, () => backUpWorktree({ home, task: TASK, worktree }));
    expect(git(worktree, "log", "-1", "--format=%an <%ae> / %cn <%ce>", backup.ref)).toBe("Software Factory <factory@localhost> / Software Factory <factory@localhost>");
    expect(git(worktree, "cat-file", "-p", backup.ref)).not.toContain("gpgsig");
  });

  it("keeps the backup private to the person who runs the factory", async () => {
    const { worktree, home } = await slot();
    await writeFile(path.join(worktree, "secret.txt"), "not for anyone else\n");
    const backup = await backUpWorktree({ home, task: TASK, worktree });
    const dir = path.join(home.root, backup.dir);
    expect((await stat(dir)).mode & 0o077).toBe(0);
    for (const name of await readdir(dir)) expect((await stat(path.join(dir, name))).mode & 0o077, name).toBe(0);
  });

  it("refuses, and writes nothing, when the folder is not a git checkout, is gone or is not absolute", async () => {
    const { base, home } = await slot();
    const plain = path.join(base, "plain");
    await mkdir(plain);
    await writeFile(path.join(plain, "f.txt"), "not in git\n");
    await expect(backUpWorktree({ home, task: TASK, worktree: plain })).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("HEAD") });
    await expect(backUpWorktree({ home, task: TASK, worktree: path.join(base, "nope") })).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("not on this machine") });
    await expect(backUpWorktree({ home, task: TASK, worktree: "relative/path" })).rejects.toMatchObject({ code: "mission-failed" });
    // A relative path that does exist from where the factory was started is still not a checkout it can be told about.
    const real = (await slot()).worktree;
    await expect(backUpWorktree({ home, task: TASK, worktree: path.relative(process.cwd(), real) })).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("not on this machine") });
    await expect(stat(home.resolve(".local", "crash-backups"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves no temporary index behind, whether it works or fails, and no ref when it fails", async () => {
    if (process.getuid?.() === 0) return; // root reads anything, so a file cannot be made unreadable
    const { worktree, home, clone, base } = await slot();
    const scratch = path.join(base, "tmp");
    await mkdir(scratch);
    await withEnv({ TMPDIR: scratch }, async () => {
      // The temporary index is made under TMPDIR, so a folder that was made and not removed would show here.
      expect(os.tmpdir()).toBe(scratch);
      await writeFile(path.join(worktree, "x.txt"), "x\n");
      const backup = await backUpWorktree({ home, task: TASK, worktree });
      expect(await readdir(scratch)).toEqual([]);
      git(clone, "update-ref", "-d", backup.ref);

      await writeFile(path.join(worktree, "locked.txt"), "no one may read this\n");
      await chmod(path.join(worktree, "locked.txt"), 0o000);
      try {
        await expect(backUpWorktree({ home, task: TASK, worktree })).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("Could not") });
      } finally {
        await chmod(path.join(worktree, "locked.txt"), 0o600);
      }
      expect(await readdir(scratch)).toEqual([]);
      expect(git(clone, "for-each-ref", "refs/backup")).toBe("");
    });
  });

  it("refuses a task id that is not one of firstmate's, so it can never be made into a path or a ref name", async () => {
    const { worktree, home, clone } = await slot();
    for (const task of ["../evil", "a/b", "w-1 build", "", "-x", "W-UPPER", "refs/heads/main", "x".repeat(70)]) {
      await expect(backUpWorktree({ home, task, worktree }), JSON.stringify(task)).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("Invalid task id") });
    }
    expect(git(clone, "for-each-ref", "refs/backup")).toBe("");
    await expect(stat(home.resolve(".local", "crash-backups"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not follow a link out of the checkout, but keeps the link itself", async () => {
    const { worktree, home, base } = await slot();
    await writeFile(path.join(base, "outside.txt"), "outside the checkout\n");
    await symlink(path.join(base, "outside.txt"), path.join(worktree, "link.txt"));
    const backup = await backUpWorktree({ home, task: TASK, worktree });
    expect(git(worktree, "ls-tree", backup.ref, "link.txt")).toMatch(/^120000 blob/);
    expect(git(worktree, "show", `${backup.ref}:link.txt`)).toBe(path.join(base, "outside.txt"));
  });
});

describe("what the item's log says about a backup", () => {
  const backup = (over: Partial<CrashBackup>): CrashBackup => ({ ref: `refs/backup/${TASK}`, commit: "c", head: "h", changed: 3, dir: `.local/crash-backups/2026-11-30/${TASK}`, patch: "uncommitted.patch", ...over });

  it("names the ref and the folder, in words the factory wrote, and fits the log's limit", () => {
    const note = backupNote(TASK, backup({}));
    expect(note).toBe(
      `Restarted the worker (${TASK}) because its terminal was gone. Its 3 unsaved files (changed, added or deleted) and its commits are kept as git ref refs/backup/${TASK} in its repository and as a patch in .local/crash-backups/2026-11-30/${TASK}`,
    );
    expect(note.length).toBeLessThanOrEqual(500);
    expect(backupNote(TASK, backup({ changed: 1 }))).toContain("Its 1 unsaved file (changed");
  });

  it("says so when there was no patch", () => {
    expect(backupNote(TASK, backup({ patch: null }))).toContain(", and notes are in .local/crash-backups/");
  });
});
