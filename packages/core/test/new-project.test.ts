import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { FactoryHome, GitActions, type NewProjectRequest, type Run, SEED_GITIGNORE, checkIdea, createNewProject, getLocalPaths, listProjects, seedReadme } from "../src";
import { fakeGh } from "./fake-gh";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const sh = promisify(execFile);
const SYSTEM_PATH = "/usr/bin:/bin";

/** A machine with a stand-in gh, and a folder on disk that stands in for github.com, so a push goes somewhere real. */
async function setup(opts: { identity?: boolean; gh?: "signed-out" } = {}) {
  const base = await tempDir();
  const gh = await fakeGh(base);
  if (opts.gh !== "signed-out") await gh.put("login", "octocat\n");
  const remotes = path.join(base, "remotes");
  const gitconfig = path.join(base, "gitconfig");
  const user = opts.identity === false ? "" : "[user]\n\tname = Test Person\n\temail = test@example.invalid\n";
  await writeFile(gitconfig, `${user}[url "file://${remotes}/"]\n\tinsteadOf = https://github.com/\n`);
  const env = { PATH: `${gh.bin}:${SYSTEM_PATH}`, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1", GH_FAKE: gh.dir, HOME: base };
  const run: Run = (bin, args, o) =>
    new Promise((resolve) => {
      execFile(bin, args, { cwd: o.cwd, env: o.env, timeout: o.timeoutMs ?? 30_000, maxBuffer: o.maxBuffer ?? 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) || (err ? err.message : "") });
      });
    });
  const actions = new GitActions({ env, run, homeDir: path.join(base, "not-your-home") });
  const home = await FactoryHome.init(path.join(base, "factory-home"));
  const parent = path.join(base, "projects");
  await mkdir(parent);
  const bare = path.join(remotes, "octocat", "x.git");
  const makeRemote = () => sh("git", ["init", "--quiet", "--bare", "-b", "main", bare]);
  await makeRemote();
  const req: NewProjectRequest = { name: "x", parent, owner: "octocat", idea: "A tool that sorts my photos." };
  const go = (r: Partial<NewProjectRequest> = {}) => createNewProject(home, actions, { ...req, ...r }, { env, run });
  return { base, gh, home, parent, bare, makeRemote, go, folder: path.join(parent, "x"), env };
}

const git = (cwd: string, ...args: string[]) => sh("git", ["-C", cwd, ...args], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });

describe("createNewProject", () => {
  it("makes the folder, the first commit, the private repository, the push and the project", async () => {
    const { go, folder, bare, home, gh } = await setup();
    const res = await go();
    expect(res.done).toEqual(["folder", "git", "repository", "push", "project"]);
    expect(res.skipped).toEqual([]);
    // git rewrites github.com to the folder that stands in for it, so that is what origin reads back as here.
    expect(res.remote).toMatch(/octocat\/x\.git$/);
    expect((await readdir(folder)).sort()).toEqual([".git", ".gitignore", "README.md"]);
    expect(await readFile(path.join(folder, "README.md"), "utf8")).toBe(seedReadme("x", "A tool that sorts my photos."));
    expect(await readFile(path.join(folder, ".gitignore"), "utf8")).toBe(SEED_GITIGNORE);
    expect((await sh("git", ["-C", bare, "rev-parse", "--verify", "refs/heads/main"])).stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
    expect((await listProjects(home)).map((p) => [p.name, p.remote, p.default_branch])).toEqual([["x", "https://github.com/octocat/x.git", "main"]]);
    expect(Object.keys(await getLocalPaths(home))).toEqual(["x"]);
    const create = (await gh.calls()).find((c) => c[0] === "repo");
    expect(create).toContain("--private");
  });

  it("starts with only a title when there is no idea", async () => {
    const { go, folder } = await setup();
    await go({ idea: undefined });
    expect(await readFile(path.join(folder, "README.md"), "utf8")).toBe("# x\n");
  });

  it("refuses a folder that is already there, and leaves it alone", async () => {
    const { go, folder } = await setup();
    await mkdir(folder);
    await writeFile(path.join(folder, "mine.txt"), "keep\n");
    await expect(go()).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("already exists") });
    expect(await readdir(folder)).toEqual(["mine.txt"]);
  });

  it("refuses a parent that is inside a checkout, and makes nothing", async () => {
    const { go, parent } = await setup();
    await git(parent, "init", "--quiet");
    await expect(go()).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("inside the git checkout") });
    expect(await readdir(parent)).toEqual([".git"]);
  });

  it("refuses the home folder as the parent", async () => {
    const { base, go } = await setup();
    const home = path.join(base, "not-your-home");
    await mkdir(home);
    await expect(go({ parent: home })).rejects.toMatchObject({ code: "git-refused" });
    expect(await readdir(home)).toEqual([]);
  });

  it("refuses a name that is not a project name", async () => {
    const { go, parent } = await setup();
    for (const name of ["../x", "a/b", ".hidden", "x.git", "", "a b"]) await expect(go({ name }), name).rejects.toMatchObject({ code: "git-refused" });
    expect(await readdir(parent)).toEqual([]);
  });

  it("removes the folder it just made when there is no git name and email, so the next try is clean", async () => {
    const { go, parent } = await setup({ identity: false });
    await expect(go()).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("no name and email") });
    expect(await readdir(parent)).toEqual([]);
  });

  it("stops before anything is made when the idea looks like a secret", async () => {
    const { go, parent, gh } = await setup();
    await expect(go({ idea: "notes\nAPI_KEY=abcdef1234567890" })).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("Line 2") });
    expect(await readdir(parent)).toEqual([]);
    expect(await gh.calls()).toEqual([]);
  });

  it("says GitHub is not signed in, keeps the work so far, and carries on from there once it is", async () => {
    const { go, folder, gh, home } = await setup({ gh: "signed-out" });
    await expect(go()).rejects.toMatchObject({ code: "git-refused", message: expect.stringMatching(/not signed in.*Done so far: folder, git/s) });
    expect(await readdir(folder)).toContain(".git");
    expect(await listProjects(home)).toEqual([]);
    await gh.put("login", "octocat\n");
    const res = await go();
    expect(res.skipped).toEqual(["folder", "git"]);
    expect(res.done).toEqual(["repository", "push", "project"]);
  });

  it("says the name is taken on GitHub, and keeps the folder for another try", async () => {
    const { go, folder, gh } = await setup();
    await gh.put("repo-exists");
    await expect(go()).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("already exists") });
    expect(await readdir(folder)).toContain(".git");
    await git(folder, "remote", "get-url", "origin").then(
      () => expect.fail("origin must not be set"),
      () => undefined,
    );
  });

  it("carries on after a push that failed, without making a second repository or a second commit", async () => {
    const { go, folder, bare, makeRemote, gh, home } = await setup();
    await rm(bare, { recursive: true, force: true });
    await expect(go()).rejects.toMatchObject({ code: "git-failed", message: expect.stringMatching(/Done so far: folder, git, repository/) });
    expect(await listProjects(home)).toEqual([]);
    const commit = (await git(folder, "rev-parse", "HEAD")).stdout;
    await makeRemote();
    const res = await go();
    expect(res.skipped).toEqual(["folder", "git", "repository"]);
    expect(res.done).toEqual(["push", "project"]);
    expect((await git(folder, "rev-parse", "HEAD")).stdout).toBe(commit);
    expect((await gh.calls()).filter((c) => c[0] === "repo")).toHaveLength(1);
  });

  it("does nothing the second time when it all worked", async () => {
    const { go } = await setup();
    await go();
    const again = await go();
    expect(again.done).toEqual(["project"]);
    expect(again.skipped).toEqual(["folder", "git", "repository", "push"]);
  });

  it("does not carry on in a repository whose origin is somewhere else", async () => {
    const { go, folder } = await setup();
    await mkdir(folder);
    await git(folder, "init", "--quiet", "-b", "main");
    await git(folder, "remote", "add", "origin", "https://github.com/someone/else.git");
    await expect(go()).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("someone/else") });
  });

  it("does not publish a checkout of the person's own that happens to have the name", async () => {
    const { go, folder, gh } = await setup();
    await mkdir(folder);
    await git(folder, "init", "--quiet", "-b", "main");
    await writeFile(path.join(folder, "mine.txt"), "keep\n");
    await git(folder, "add", ".");
    await git(folder, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "mine");
    await expect(go()).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("not a project this started") });
    expect(await gh.calls()).toEqual([]);
  });

  it("never removes a folder it did not make", async () => {
    const { go, folder } = await setup({ identity: false });
    await mkdir(folder);
    await git(folder, "init", "--quiet", "-b", "main");
    await writeFile(path.join(folder, "mine.txt"), "keep\n");
    await expect(go()).rejects.toBeDefined();
    expect(await stat(path.join(folder, "mine.txt"))).toBeDefined();
  });
});

describe("checkIdea", () => {
  it("allows plain text and nothing, and refuses a long one", () => {
    expect(() => checkIdea(undefined)).not.toThrow();
    expect(() => checkIdea("Line one\n\nLine two, with ünïcode and tabs\t.")).not.toThrow();
    expect(() => checkIdea("x".repeat(4001))).toThrow(/longer than/);
    expect(() => checkIdea("a\u0000b")).toThrow(/control characters/);
  });
});
