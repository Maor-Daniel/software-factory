import { execFile } from "node:child_process";
import { mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { FactoryHome, bareRepositoryMessage, getLocalPaths, listProjects, noOriginMessage, notARepositoryMessage, registerProject, stripCredentials } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const run = promisify(execFile);

async function gitRepo(dir: string, remote?: string, branch = "main"): Promise<string> {
  await mkdir(dir, { recursive: true });
  await run("git", ["-C", dir, "init", "-q", "-b", branch]);
  if (remote) await run("git", ["-C", dir, "remote", "add", "origin", remote]);
  return realpath(dir);
}

describe("stripCredentials", () => {
  it("drops a password from https remotes and leaves other forms alone", () => {
    expect(stripCredentials("https://user:ghp_secret@github.com/acme/web.git")).toBe("https://github.com/acme/web.git");
    expect(stripCredentials("https://token@github.com/acme/web.git")).toBe("https://github.com/acme/web.git");
    expect(stripCredentials("git@github.com:acme/web.git")).toBe("git@github.com:acme/web.git");
    expect(stripCredentials("https://github.com/acme/web.git")).toBe("https://github.com/acme/web.git");
  });
});

describe("registerProject", () => {
  it("records the remote, default branch and the machine-local checkout", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const repo = await gitRepo(path.join(base, "code", "acme-web"), "git@github.com:acme/web.git", "trunk");

    const project = await registerProject(home, repo);
    expect(project).toMatchObject({
      name: "acme-web",
      remote: "git@github.com:acme/web.git",
      default_branch: "trunk",
      delivery_mode: "no-mistakes",
    });
    expect((await listProjects(home)).map((p) => p.name)).toEqual(["acme-web"]);
    expect(await getLocalPaths(home)).toEqual({ "acme-web": repo });
  });

  it("never writes credentials from the remote URL into the exportable project file", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const repo = await gitRepo(path.join(base, "r"), "https://me:ghp_supersecret123@github.com/acme/web.git");
    await registerProject(home, repo, { name: "web" });
    const file = await readFile(home.resolve("projects", "web", "project.yaml"), "utf8");
    expect(file).toContain("https://github.com/acme/web.git");
    expect(file).not.toContain("ghp_supersecret123");
  });

  it("accepts a subfolder, registers again without losing settings, and updates the checkout", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const repo = await gitRepo(path.join(base, "a", "web"), "git@github.com:acme/web.git");
    await mkdir(path.join(repo, "src"));
    await registerProject(home, path.join(repo, "src"), { name: "web" });
    expect((await getLocalPaths(home)).web).toBe(repo);

    const { saveProject } = await import("../src");
    await saveProject(home, { name: "web", remote: "git@github.com:acme/web.git", delivery_mode: "direct-pr", skills: ["x"] });
    const moved = await gitRepo(path.join(base, "b", "web"), "git@github.com:acme/web.git");
    const again = await registerProject(home, moved, { name: "web" });
    expect(again).toMatchObject({ delivery_mode: "direct-pr", skills: ["x"] });
    expect((await getLocalPaths(home)).web).toBe(moved);
  });

  it("explains why it refuses", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    await mkdir(path.join(base, "plain"));
    await expect(registerProject(home, path.join(base, "plain"))).rejects.toMatchObject({
      code: "project-not-git",
      message: expect.stringMatching(/plain is not a git repository, so it cannot be a project yet.*`git init`.*`git remote add origin/),
    });
    await expect(registerProject(home, path.join(base, "missing"))).rejects.toMatchObject({ code: "project-invalid" });

    const noRemote = await gitRepo(path.join(base, "no-remote"));
    await expect(registerProject(home, noRemote)).rejects.toMatchObject({ code: "project-no-origin", message: expect.stringMatching(/no remote yet.*`git remote add origin/) });

    const a = await gitRepo(path.join(base, "a", "web"), "git@github.com:acme/web.git");
    const b = await gitRepo(path.join(base, "b", "web"), "git@github.com:other/web.git");
    await registerProject(home, a);
    await expect(registerProject(home, b)).rejects.toMatchObject({ message: expect.stringMatching(/already exists for git@github.com:acme\/web.git/) });
    await expect(registerProject(home, b, { name: "../x" })).rejects.toMatchObject({ code: "invalid-name" });
  });
});

describe("a repository without a remote called origin", () => {
  async function withRemotes(name: string, remotes: Record<string, string>): Promise<{ home: FactoryHome; dir: string }> {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const dir = await gitRepo(path.join(base, name));
    for (const [remote, url] of Object.entries(remotes)) await run("git", ["-C", dir, "remote", "add", remote, url]);
    return { home, dir };
  }

  it("is told it has no remote at all, and the command that adds one", async () => {
    const { home, dir } = await withRemotes("bare", {});
    const err = await registerProject(home, dir).catch((e) => e);
    expect(err.code).toBe("project-no-origin");
    expect(err.message).toContain("no remote yet");
    expect(err.message).toContain("Add one with `git remote add origin <address of the repository on GitHub>`.");
    expect(err.message).not.toContain("only");
    expect(await listProjects(home)).toEqual([]);
  });

  it("is told which remotes it does have, and the command that renames one to origin", async () => {
    const { home, dir } = await withRemotes("fork", { upstream: "git@github.com:acme/web.git" });
    const err = await registerProject(home, dir).catch((e) => e);
    expect(err.message).toContain("no remote named origin, only upstream.");
    expect(err.message).toContain("Rename it with `git remote rename upstream origin`.");
    expect(err.message).not.toContain("no remote yet");
    expect(await listProjects(home)).toEqual([]);
  });

  it("names every remote it has when there are several, and offers the first as the example", async () => {
    const { home, dir } = await withRemotes("many", { upstream: "git@github.com:acme/web.git", fork: "git@github.com:me/web.git" });
    const err = await registerProject(home, dir).catch((e) => e);
    expect(err.message).toContain("only fork, upstream.");
    expect(err.message).toContain("Rename one of them with `git remote rename fork origin`.");
  });

  it("never puts a remote's address in the message, because an address can carry a password", async () => {
    const { home, dir } = await withRemotes("secret", { upstream: "https://someone:ghp_secretsecretsecret@github.com/acme/web.git" });
    const err = await registerProject(home, dir).catch((e) => e);
    expect(err.message).toContain("only upstream.");
    expect(err.message).not.toContain("secretsecret");
    expect(err.message).not.toContain("github.com");
  });
});

describe("noOriginMessage", () => {
  it("says the same things in plain words, with no dashes or semicolons", () => {
    for (const others of [[], ["upstream"], ["a", "b"]]) {
      const text = noOriginMessage(others);
      expect(text).not.toMatch(/[\u2013\u2014;]/);
      expect(text).toContain("open pull requests");
      expect(text).toContain("tell repositories apart");
      // One command, in backticks, for a screen to show as code.
      expect(text.match(/`[^`]+`/g)).toHaveLength(1);
    }
  });
});

describe("notARepositoryMessage", () => {
  it("names the folder, says why a project must be a git repository and gives the commands, with no dashes or semicolons", () => {
    const text = notARepositoryMessage("/Users/me/RA_TOOL");
    expect(text).toContain("/Users/me/RA_TOOL is not a git repository, so it cannot be a project yet.");
    expect(text).toContain("`git init`");
    expect(text).toContain("`git remote add origin <address of the repository on GitHub>`");
    expect(text).not.toMatch(/[\u2013\u2014;]/);
    expect(text.match(/`[^`]+`/g)).toHaveLength(2);
  });
});

describe("a bare repository", () => {
  it("is not a project, and is not told to run git init in it, which would damage it", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const bare = path.join(base, "remote.git");
    await run("git", ["init", "-q", "--bare", "-b", "main", bare]);
    for (const folder of [bare, path.join(bare, "objects")]) {
      const err = await registerProject(home, folder).catch((e) => e);
      expect(err.code, folder).toBe("project-invalid");
      expect(err.message).toContain("bare git repository");
      expect(err.message).toContain("`git clone`");
      expect(err.message).not.toContain("git init");
    }
    expect(await listProjects(home)).toEqual([]);
  });

  it("is told apart from a folder that is just not a repository", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    await mkdir(path.join(base, "plain"));
    await expect(registerProject(home, path.join(base, "plain"))).rejects.toMatchObject({ code: "project-not-git" });
  });
});

describe("bareRepositoryMessage", () => {
  it("names the folder and what to do, with no dashes or semicolons and one command", () => {
    const text = bareRepositoryMessage("/srv/git/web.git");
    expect(text).toContain("/srv/git/web.git is a bare git repository");
    expect(text).not.toMatch(/[\u2013\u2014;]/);
    expect(text.match(/`[^`]+`/g)).toEqual(["`git clone`"]);
  });
});
