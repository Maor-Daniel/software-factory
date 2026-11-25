import { execFile } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { FactoryHome, firstmateRoot, installFirstmate } from "../src";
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
    expect(res).toEqual({ root: home.resolve(".tools", "firstmate"), commit: first, installed: true });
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
});
