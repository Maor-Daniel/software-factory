import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { FIRSTMATE_PINNED, FactoryHome, firstmateRoot, installFirstmate, isVerifiedCommit } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const sh = promisify(execFile);
const GIT = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];

/** A local repo standing in for the firstmate GitHub repo, with two commits. */
async function upstream(base: string) {
  const dir = path.join(base, "upstream");
  await mkdir(dir, { recursive: true });
  await sh("git", ["-C", dir, "init", "-q", "-b", "main"]);
  await writeFile(path.join(dir, "AGENTS.md"), "v1\n");
  await sh("git", ["-C", dir, "add", "."]);
  await sh("git", ["-C", dir, ...GIT, "commit", "-q", "-m", "first"]);
  const first = (await sh("git", ["-C", dir, "rev-parse", "--short", "HEAD"])).stdout.trim();
  await writeFile(path.join(dir, "later.txt"), "after the pinned commit\n");
  await sh("git", ["-C", dir, "add", "."]);
  await sh("git", ["-C", dir, ...GIT, "commit", "-q", "-m", "second"]);
  return { dir, first };
}

describe("installFirstmate", () => {
  it("clones the repo and checks out exactly the pinned commit", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const { dir, first } = await upstream(base);

    const res = await installFirstmate(home, { repo: dir, ref: first, env: {} });
    expect(res).toEqual({ root: home.resolve(".tools", "firstmate"), commit: first, installed: true, atVerifiedCommit: false });
    expect(await readFile(path.join(res.root, "AGENTS.md"), "utf8")).toBe("v1\n");
    await expect(stat(path.join(res.root, "later.txt"))).rejects.toThrow(); // the newer commit was not taken
  });

  it("does nothing when it is already installed", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const { dir, first } = await upstream(base);
    await installFirstmate(home, { repo: dir, ref: first, env: {} });
    const again = await installFirstmate(home, { repo: path.join(base, "does-not-exist"), ref: first, env: {} });
    expect(again).toMatchObject({ installed: false, commit: first });
  });

  it("leaves nothing behind when the commit does not exist, so it can be tried again", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const { dir, first } = await upstream(base);
    await expect(installFirstmate(home, { repo: dir, ref: "deadbeef", env: {} })).rejects.toMatchObject({ code: "mission-failed" });
    await expect(stat(home.resolve(".tools", "firstmate"))).rejects.toThrow();
    await expect(installFirstmate(home, { repo: dir, ref: first, env: {} })).resolves.toMatchObject({ installed: true });
  });

  it("honours FACTORY_FIRSTMATE_DIR for where firstmate lives", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    expect(firstmateRoot(home, {})).toBe(home.resolve(".tools", "firstmate"));
    expect(firstmateRoot(home, { FACTORY_FIRSTMATE_DIR: path.join(base, "elsewhere") })).toBe(path.join(base, "elsewhere"));
  });

  describe("never removes anything it did not create", () => {
    it("leaves a non-empty folder alone, even though the install cannot go there", async () => {
      const base = await tempDir();
      const home = await FactoryHome.init(path.join(base, "home"));
      const { dir, first } = await upstream(base);
      // The user's own folder, which FACTORY_FIRSTMATE_DIR happens to point at. This used to be deleted when the clone failed.
      const mine = path.join(base, "my-notes");
      await mkdir(path.join(mine, "sub"), { recursive: true });
      await writeFile(path.join(mine, "important.txt"), "do not delete me");
      await writeFile(path.join(mine, "sub", "more.txt"), "nor me");

      await expect(installFirstmate(home, { repo: dir, ref: first, env: { FACTORY_FIRSTMATE_DIR: mine } })).rejects.toMatchObject({
        code: "mission-failed",
        message: expect.stringMatching(/not empty and is not a git checkout/),
      });
      // Also when the clone itself would have failed.
      await expect(installFirstmate(home, { repo: path.join(base, "nowhere"), env: { FACTORY_FIRSTMATE_DIR: mine } })).rejects.toThrow();

      expect(await readFile(path.join(mine, "important.txt"), "utf8")).toBe("do not delete me");
      expect(await readFile(path.join(mine, "sub", "more.txt"), "utf8")).toBe("nor me");
    });

    it("leaves a file in the way alone", async () => {
      const base = await tempDir();
      const home = await FactoryHome.init(path.join(base, "home"));
      const { dir, first } = await upstream(base);
      const file = path.join(base, "a-file");
      await writeFile(file, "just a file");
      await expect(installFirstmate(home, { repo: dir, ref: first, env: { FACTORY_FIRSTMATE_DIR: file } })).rejects.toMatchObject({
        message: expect.stringContaining("is not a folder"),
      });
      expect(await readFile(file, "utf8")).toBe("just a file");
    });

    it("installs into an empty folder the user made, and keeps that folder if the install fails", async () => {
      const base = await tempDir();
      const home = await FactoryHome.init(path.join(base, "home"));
      const { dir, first } = await upstream(base);
      const empty = path.join(base, "reserved");
      await mkdir(empty);

      // A bad ref makes the clone succeed and the checkout fail: the clone's leftovers go, the folder stays.
      await expect(installFirstmate(home, { repo: dir, ref: "deadbeef", env: { FACTORY_FIRSTMATE_DIR: empty } })).rejects.toThrow();
      expect((await stat(empty)).isDirectory()).toBe(true);
      expect(await readdir(empty)).toEqual([]);

      const ok = await installFirstmate(home, { repo: dir, ref: first, env: { FACTORY_FIRSTMATE_DIR: empty } });
      expect(ok).toMatchObject({ installed: true, root: empty, commit: first });
      expect(await readFile(path.join(empty, "AGENTS.md"), "utf8")).toBe("v1\n");
    });

    it("removes the folder it created itself when the install fails", async () => {
      const base = await tempDir();
      const home = await FactoryHome.init(path.join(base, "home"));
      const { dir } = await upstream(base);
      const target = path.join(base, "will-be-created", "firstmate");
      await expect(installFirstmate(home, { repo: dir, ref: "deadbeef", env: { FACTORY_FIRSTMATE_DIR: target } })).rejects.toThrow();
      await expect(stat(target)).rejects.toThrow();
    });
  });

  it("says whether firstmate is at the commit the adapter was verified against", async () => {
    expect(isVerifiedCommit(`${FIRSTMATE_PINNED}0123456789abcdef0123456789abcdef`)).toBe(true);
    expect(isVerifiedCommit("0123456789abcdef0123456789abcdef01234567")).toBe(false);
    expect(isVerifiedCommit("")).toBe(false);
    expect(isVerifiedCommit("abc123", "abc")).toBe(true);

    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const { dir, first } = await upstream(base);
    const res = await installFirstmate(home, { repo: dir, ref: first, env: {} });
    expect(res.atVerifiedCommit).toBe(false); // a local stand-in repo is not the pinned commit
    // An existing clone is accepted as it is, and still reported.
    expect(await installFirstmate(home, { env: {} })).toMatchObject({ installed: false, atVerifiedCommit: false });
  });
});
