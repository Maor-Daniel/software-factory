import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FactoryError, MAX_FOLDERS, compareFolderNames, enclosingBare, isBareRepository, isPermissionDenied, listFolders, systemPrivateFolders } from "../src";

const sh = promisify(execFile);

let base: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "sf-folders-")));
});
afterEach(async () => {
  await chmod(path.join(base, "locked"), 0o755).catch(() => undefined);
  await rm(base, { recursive: true, force: true });
});

const dir = (...parts: string[]) => mkdir(path.join(base, ...parts), { recursive: true });
const names = (l: { folders: { name: string }[] }) => l.folders.map((f) => f.name);

describe("listFolders", () => {
  it("lists the folders in a folder, and no files", async () => {
    await dir("app");
    await dir("notes");
    await writeFile(path.join(base, "readme.md"), "hi");
    await writeFile(path.join(base, "app.log"), "");
    const listing = await listFolders(base);
    expect(names(listing)).toEqual(["app", "notes"]);
    expect(listing.path).toBe(base);
    expect(listing.truncated).toBe(false);
  });

  it("sorts without caring about capital letters", async () => {
    for (const n of ["beta", "Alpha", "gamma", "Delta", "apple", "Zed"]) await dir(n);
    expect(names(await listFolders(base))).toEqual(["Alpha", "apple", "beta", "Delta", "gamma", "Zed"]);
  });

  it("puts folders that differ only in capital letters in a fixed order, where the disk keeps them apart", async () => {
    for (const n of ["beta", "Beta", "alpha", "Alpha"]) await dir(n);
    const got = names(await listFolders(base));
    // A disk that ignores case (the default on a Mac) holds one folder for each pair, so there is nothing to put in order there.
    if (got.length === 4) expect(got).toEqual(["Alpha", "alpha", "Beta", "beta"]);
    else expect(got).toHaveLength(2);
  });

  it("marks the roots of git checkouts, whether .git is a folder or a file", async () => {
    await dir("plain");
    await dir("repo");
    await sh("git", ["-C", path.join(base, "repo"), "init", "--quiet", "-b", "main"]);
    // A linked worktree has a .git file that points at the real one.
    await dir("worktree");
    await writeFile(path.join(base, "worktree", ".git"), "gitdir: /somewhere/else\n");
    // A folder that merely sits inside a repository is not a root.
    await dir("repo", "inner");
    const listing = await listFolders(base);
    expect(Object.fromEntries(listing.folders.map((f) => [f.name, f.git]))).toEqual({ plain: false, repo: true, worktree: true });
    expect(listing.git).toBe(false);
    expect(listing.repo).toBeNull();
    const inside = await listFolders(path.join(base, "repo"));
    expect(inside.git).toBe(true);
    expect(inside.repo).toBe(path.join(base, "repo"));
    expect(Object.fromEntries(inside.folders.map((f) => [f.name, f.git]))).toEqual({ inner: false });
    const deeper = await listFolders(path.join(base, "repo", "inner"));
    expect(deeper.git).toBe(false);
    // A folder inside a checkout says which checkout holds it.
    expect(deeper.repo).toBe(path.join(base, "repo"));
  });

  it("finds the checkout that holds a folder however deep it is, and the closest one when there are two", async () => {
    await dir("outer", "mid", "deep");
    await sh("git", ["-C", path.join(base, "outer"), "init", "--quiet", "-b", "main"]);
    expect((await listFolders(path.join(base, "outer", "mid", "deep"))).repo).toBe(path.join(base, "outer"));
    // A checkout inside another one, such as a submodule or a clone kept in a folder of a repository.
    await sh("git", ["-C", path.join(base, "outer", "mid"), "init", "--quiet", "-b", "main"]);
    const nested = await listFolders(path.join(base, "outer", "mid", "deep"));
    expect(nested.repo).toBe(path.join(base, "outer", "mid"));
    expect(nested.git).toBe(false);
    expect((await listFolders(path.join(base, "outer", "mid"))).git).toBe(true);
  });

  it("says a folder that no checkout holds is in none, all the way up to the top of the disk", async () => {
    await dir("free", "sub");
    const listing = await listFolders(path.join(base, "free", "sub"));
    expect(listing.repo).toBeNull();
    expect(listing.git).toBe(false);
  });

  it("leaves out folders whose names start with a dot, says how many, and shows them when asked", async () => {
    await dir("visible");
    await dir(".config");
    await dir(".cache");
    const hidden = await listFolders(base);
    expect(names(hidden)).toEqual(["visible"]);
    expect(hidden.hiddenCount).toBe(2);
    const all = await listFolders(base, { showHidden: true });
    expect(names(all)).toEqual([".cache", ".config", "visible"]);
    expect(all.hiddenCount).toBe(0);
    expect((await listFolders(base, { showHidden: false })).hiddenCount).toBe(2);
  });

  it("counts a hidden folder that is only a link, and not a hidden file", async () => {
    await writeFile(path.join(base, ".env"), "x");
    await dir("real");
    await symlink(path.join(base, "real"), path.join(base, ".alias"));
    expect((await listFolders(base)).hiddenCount).toBe(1);
  });

  it("follows a link to a folder and says it is a link, and drops a link to a file or to nothing", async () => {
    await dir("real");
    await writeFile(path.join(base, "file.txt"), "x");
    await symlink(path.join(base, "real"), path.join(base, "alias"));
    await symlink(path.join(base, "file.txt"), path.join(base, "to-file"));
    await symlink(path.join(base, "gone"), path.join(base, "broken"));
    const listing = await listFolders(base);
    expect(listing.folders).toEqual([
      { name: "alias", git: false, link: true },
      { name: "real", git: false, link: false },
    ]);
  });

  it("does not look inside the folders it is told to leave alone, and lists them like any other", async () => {
    await dir("guarded");
    await dir("open");
    await writeFile(path.join(base, "guarded", ".git"), "gitdir: x");
    await writeFile(path.join(base, "open", ".git"), "gitdir: x");
    const probed: string[] = [];
    const listing = await listFolders(base, { isPrivate: (f) => (probed.push(f), f === path.join(base, "guarded")) });
    expect(listing.folders).toEqual([
      { name: "guarded", git: false, link: false },
      { name: "open", git: true, link: false },
    ]);
    expect(probed.sort()).toEqual([path.join(base, "guarded"), path.join(base, "open")]);
  });

  it("looks at the folder it was asked about even when that one is private, because someone chose to open it", async () => {
    await dir("guarded");
    await writeFile(path.join(base, "guarded", ".git"), "gitdir: x");
    const listing = await listFolders(path.join(base, "guarded"), { isPrivate: () => true });
    expect(listing.git).toBe(true);
  });

  it("sees a git checkout through a link", async () => {
    await dir("repo");
    await sh("git", ["-C", path.join(base, "repo"), "init", "--quiet", "-b", "main"]);
    await symlink(path.join(base, "repo"), path.join(base, "shortcut"));
    expect((await listFolders(base)).folders.find((f) => f.name === "shortcut")).toEqual({ name: "shortcut", git: true, link: true });
  });

  it("answers with the real path when it is given a link, so going up leads to the real parent", async () => {
    await dir("outer", "inner");
    await dir("elsewhere");
    await symlink(path.join(base, "outer", "inner"), path.join(base, "elsewhere", "door"));
    const listing = await listFolders(path.join(base, "elsewhere", "door"));
    expect(listing.path).toBe(path.join(base, "outer", "inner"));
    expect(listing.parent).toBe(path.join(base, "outer"));
  });

  it("gives the folder that holds this one, and nothing at the top of the disk", async () => {
    await dir("a", "b");
    expect((await listFolders(path.join(base, "a", "b"))).parent).toBe(path.join(base, "a"));
    expect((await listFolders(path.join(base, "a", "b", ".."))).path).toBe(path.join(base, "a"));
    expect((await listFolders("/")).parent).toBeNull();
    expect((await listFolders(path.dirname(base))).parent).not.toBeNull();
  });

  it("stops at the limit and says so, with the first folders in order", async () => {
    for (const n of ["e", "b", "d", "a", "c"]) await dir(n);
    const cut = await listFolders(base, { limit: 3 });
    expect(names(cut)).toEqual(["a", "b", "c"]);
    expect(cut.truncated).toBe(true);
    expect((await listFolders(base, { limit: 5 })).truncated).toBe(false);
    expect(names(await listFolders(base, { limit: 5 }))).toHaveLength(5);
    expect(MAX_FOLDERS).toBe(1000);
  });

  it("does not count the folders it left out as hidden when it cuts the list short", async () => {
    for (const n of ["a", "b", "c", ".h"]) await dir(n);
    const cut = await listFolders(base, { limit: 2 });
    expect(cut.hiddenCount).toBe(1);
    expect(cut.truncated).toBe(true);
  });

  it("checks every folder of a long list, not only the first batch", async () => {
    for (let i = 0; i < 150; i++) await dir(`f${String(i).padStart(3, "0")}`);
    await writeFile(path.join(base, "f149", ".git"), "gitdir: x");
    const listing = await listFolders(base);
    expect(listing.folders).toHaveLength(150);
    expect(listing.folders.filter((f) => f.git).map((f) => f.name)).toEqual(["f149"]);
  });

  it("says a missing folder, a file and a path through a file are not folders", async () => {
    await writeFile(path.join(base, "file.txt"), "x");
    for (const bad of [path.join(base, "nope"), path.join(base, "file.txt"), path.join(base, "file.txt", "under")]) {
      await expect(listFolders(bad), bad).rejects.toMatchObject({ code: "folder-not-found", message: expect.stringContaining("Not a folder") });
    }
  });

  it.skipIf(process.getuid?.() === 0)("says so, in words, for a folder the system will not let it read", async () => {
    await dir("locked");
    await chmod(path.join(base, "locked"), 0o000);
    const err = await listFolders(path.join(base, "locked")).catch((e) => e);
    expect(err).toBeInstanceOf(FactoryError);
    expect(err).toMatchObject({ code: "folder-unreadable", message: expect.stringContaining("cannot be read") });
  });

  it("does not change anything", async () => {
    await dir("a");
    await writeFile(path.join(base, "f"), "x");
    await listFolders(base, { showHidden: true });
    expect((await listFolders(base)).folders).toHaveLength(1);
    expect((await sh("ls", ["-A", base])).stdout.trim().split("\n")).toEqual(["a", "f"]);
  });
});

describe("compareFolderNames", () => {
  it("goes by letters whatever their case, and puts a capital first when the letters are the same", () => {
    expect(compareFolderNames("apple", "Banana")).toBeLessThan(0);
    expect(compareFolderNames("Banana", "apple")).toBeGreaterThan(0);
    expect(compareFolderNames("Alpha", "alpha")).toBeLessThan(0);
    expect(compareFolderNames("alpha", "Alpha")).toBeGreaterThan(0);
    expect(compareFolderNames("alpha", "alpha")).toBe(0);
    expect(["b", "B", "a", "A"].sort(compareFolderNames)).toEqual(["A", "a", "B", "b"]);
  });
});

describe("isPermissionDenied", () => {
  it("is true for the two ways a system says no, and for nothing else", () => {
    expect(isPermissionDenied(Object.assign(new Error("x"), { code: "EACCES" }))).toBe(true);
    expect(isPermissionDenied(Object.assign(new Error("x"), { code: "EPERM" }))).toBe(true);
    for (const other of [Object.assign(new Error("x"), { code: "ENOENT" }), Object.assign(new Error("x"), { code: "ENOTDIR" }), new Error("x"), null, undefined, "EACCES"]) {
      expect(isPermissionDenied(other)).toBe(false);
    }
  });
});

describe("systemPrivateFolders", () => {
  it("names the folders a Mac asks permission for, in the home folder and among the disks", () => {
    const isPrivate = systemPrivateFolders("/Users/me", "darwin");
    for (const f of ["/Users/me/Desktop", "/Users/me/Documents", "/Users/me/Downloads", "/Volumes/Backup", "/Volumes/Camera"]) expect(isPrivate(f), f).toBe(true);
    for (const f of ["/Users/me", "/Users/me/code", "/Users/me/Documents/code", "/Users/me/desktop", "/Users/other/Documents", "/Volumes", "/Volumes/Backup/code", "/Documents"]) expect(isPrivate(f), f).toBe(false);
  });

  it("names nothing on a system that does not ask", () => {
    for (const platform of ["linux", "win32"] as const) {
      const isPrivate = systemPrivateFolders("/home/me", platform);
      for (const f of ["/home/me/Documents", "/home/me/Desktop", "/Volumes/Backup"]) expect(isPrivate(f), `${platform} ${f}`).toBe(false);
    }
  });
});

describe("bare repositories", () => {
  it("are recognised by HEAD, objects and refs together, and not by any one of them", async () => {
    await dir("bare", "objects");
    await dir("bare", "refs");
    expect(await isBareRepository(path.join(base, "bare"))).toBe(false);
    await writeFile(path.join(base, "bare", "HEAD"), "ref: refs/heads/main\n");
    expect(await isBareRepository(path.join(base, "bare"))).toBe(true);
    for (const missing of ["HEAD", "objects", "refs"]) {
      await dir("partial");
      for (const part of ["HEAD", "objects", "refs"]) {
        if (part === missing) continue;
        if (part === "HEAD") await writeFile(path.join(base, "partial", "HEAD"), "x");
        else await dir("partial", part);
      }
      expect(await isBareRepository(path.join(base, "partial")), `without ${missing}`).toBe(false);
      await rm(path.join(base, "partial"), { recursive: true });
    }
  });

  it("are not mistaken for a folder that has HEAD as a folder, or for a checkout", async () => {
    await dir("odd", "HEAD");
    await dir("odd", "objects");
    await dir("odd", "refs");
    expect(await isBareRepository(path.join(base, "odd"))).toBe(false);
    await dir("checkout");
    await sh("git", ["-C", path.join(base, "checkout"), "init", "--quiet", "-b", "main"]);
    expect(await isBareRepository(path.join(base, "checkout"))).toBe(false);
  });

  it("are found from a folder inside one, and the closest is the one that is named", async () => {
    await sh("git", ["init", "--quiet", "--bare", "-b", "main", path.join(base, "remote.git")]);
    expect(await enclosingBare(path.join(base, "remote.git"))).toBe(path.join(base, "remote.git"));
    expect(await enclosingBare(path.join(base, "remote.git", "objects", "pack"))).toBe(path.join(base, "remote.git"));
    await dir("plain", "sub");
    expect(await enclosingBare(path.join(base, "plain", "sub"))).toBeNull();
  });

  it("are said to be one in the listing of the folder, and only of that folder", async () => {
    await sh("git", ["init", "--quiet", "--bare", "-b", "main", path.join(base, "remote.git")]);
    await dir("plain");
    expect((await listFolders(path.join(base, "remote.git"))).bare).toBe(true);
    expect((await listFolders(path.join(base, "plain"))).bare).toBe(false);
    expect((await listFolders(base)).bare).toBe(false);
  });
});
