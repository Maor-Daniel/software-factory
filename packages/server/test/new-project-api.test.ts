import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { FactoryError, FactoryHome, type GitActionsApi } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const sh = promisify(execFile);
const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const YES = { acknowledge: true };

let base: string;
let parent: string;
let remote: string;
let app: ReturnType<typeof createApp>;
let calls: string[];
let fail: Error | null;

/** Real folders and real git, with a bare folder in place of GitHub. Only what needs GitHub itself is pretended. */
function actions(): GitActionsApi {
  const unused = async () => {
    throw new Error("not used");
  };
  const g = (cwd: string, ...args: string[]) => sh("git", ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args]);
  return {
    previewInit: unused,
    githubStatus: unused,
    identity: unused,
    setIdentity: unused,
    setupCredentials: unused,
    async createFolder(p, name) {
      calls.push("createFolder");
      if (fail) throw fail;
      const folder = path.join(p, name);
      await mkdir(folder);
      return { folder };
    },
    async init(folder) {
      calls.push("init");
      await g(folder, "init", "--quiet", "-b", "main");
      await g(folder, "add", "-A");
      await g(folder, "commit", "--quiet", "-m", "First commit");
      return { root: folder, branch: "main", commit: "abc", files: 2 };
    },
    async createRepo(folder, req) {
      calls.push("createRepo");
      await g(folder, "remote", "add", "origin", remote);
      return { ...req, url: remote };
    },
    async push(folder, branch) {
      calls.push("push");
      await g(folder, "push", "--quiet", "origin", branch);
      return { remote, branch, commits: 1 };
    },
  };
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "sf-new-project-api-")));
  parent = path.join(base, "projects");
  remote = path.join(base, "remote.git");
  await mkdir(parent);
  await sh("git", ["init", "--quiet", "--bare", "-b", "main", remote]);
  calls = [];
  fail = null;
  const home = await FactoryHome.init(path.join(base, "home"));
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, gitActions: actions() });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function post(json: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) {
  const res = await app.request("/api/projects/new", {
    method: "POST",
    headers: { host: HOST, ...headers, "content-type": "application/json" },
    body: typeof json === "string" ? json : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}

describe("POST /api/projects/new", () => {
  it("makes the project and answers with what was done", async () => {
    const res = await post({ name: "photos", parent, owner: "octocat", idea: "Sort my photos.", ...YES });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ folder: path.join(parent, "photos"), done: ["folder", "git", "repository", "push", "project"], skipped: [], project: { name: "photos", default_branch: "main" } });
    expect(calls).toEqual(["createFolder", "init", "createRepo", "push"]);
    const listed = await app.request("/api/projects", { headers: { host: HOST, authorization: `Bearer ${TOKEN}` } });
    const body = (await listed.json()) as { projects: { name: string }[]; checkouts: Record<string, string> };
    expect(body.projects.map((p) => p.name)).toEqual(["photos"]);
    expect(body.checkouts.photos).toBe(path.join(parent, "photos"));
  });

  it("does nothing for anything that is not a plain yes, or a body it does not know", async () => {
    const ok = { name: "photos", parent, owner: "octocat" };
    for (const body of [ok, { ...ok, acknowledge: false }, { ...ok, acknowledge: "true" }, { ...ok, acknowledge: true, force: true }, { ...ok, name: "", acknowledge: true }, { ...ok, idea: "x".repeat(4001), acknowledge: true }, "not json"]) {
      expect((await post(body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expect((await post({ ...ok, parent: "relative/dir", ...YES })).json.error).toContain("full path of the folder");
    expect(calls).toEqual([]);
    expect(await readdir(parent)).toEqual([]);
  });

  it("needs the token, and is turned away from another host", async () => {
    const body = { name: "photos", parent, owner: "octocat", ...YES };
    expect((await post(body, {})).status).toBe(401);
    expect((await post(body, { host: "evil.example", authorization: `Bearer ${TOKEN}` })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("refuses an idea that looks like a secret before anything is made", async () => {
    const res = await post({ name: "photos", parent, owner: "octocat", idea: "API_KEY=abcdef1234567890", ...YES });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("git-refused");
    expect(calls).toEqual([]);
  });

  it("says whose problem it is when a step fails, and what was done before it", async () => {
    fail = new FactoryError("git-failed", "The folder could not be made");
    const res = await post({ name: "photos", parent, owner: "octocat", ...YES });
    expect(res.status).toBe(502);
    expect(res.json.error).toContain("Done so far: nothing yet");
  });
});
