import { execFile } from "node:child_process";
import { mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { FactoryHome, getLocalPaths, listProjects, registerProject, stripCredentials } from "../src";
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
    await expect(registerProject(home, path.join(base, "plain"))).rejects.toMatchObject({ code: "project-invalid", message: expect.stringMatching(/git repository/) });
    await expect(registerProject(home, path.join(base, "missing"))).rejects.toMatchObject({ code: "project-invalid" });

    const noRemote = await gitRepo(path.join(base, "no-remote"));
    await expect(registerProject(home, noRemote)).rejects.toMatchObject({ message: expect.stringMatching(/no origin remote/) });

    const a = await gitRepo(path.join(base, "a", "web"), "git@github.com:acme/web.git");
    const b = await gitRepo(path.join(base, "b", "web"), "git@github.com:other/web.git");
    await registerProject(home, a);
    await expect(registerProject(home, b)).rejects.toMatchObject({ message: expect.stringMatching(/already exists for git@github.com:acme\/web.git/) });
    await expect(registerProject(home, b, { name: "../x" })).rejects.toMatchObject({ code: "invalid-name" });
  });
});
