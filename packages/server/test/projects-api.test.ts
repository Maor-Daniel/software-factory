import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { FIRSTMATE_PINNED, FIRSTMATE_REPO, FactoryError, FactoryHome, type FirstmateInstallResult, listProjects, saveProject } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkoutPath, createApp } from "../src";

const sh = promisify(execFile);
const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);

let base: string;
let home: FactoryHome;
let installs: number;
let installResult: () => Promise<FirstmateInstallResult>;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-projects-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  installs = 0;
  installResult = async () => ({ root: home.resolve(".tools", "firstmate"), commit: "2f000eb", installed: true, atVerifiedCommit: true });
  app = createApp({
    home,
    token: TOKEN,
    allowedHosts: [HOST],
    supervisorStatus: () => null,
    installFirstmate: async () => {
      installs++;
      return installResult();
    },
  });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function call(method: string, url: string, json?: unknown) {
  const res = await app.request(url, {
    method,
    headers: { host: HOST, authorization: `Bearer ${TOKEN}`, ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : typeof json === "string" ? json : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}

/** A real git checkout, with an origin remote that nothing ever contacts. */
async function checkout(name: string, remote: string | null = `git@github.com:acme/${name}.git`, parent = base): Promise<string> {
  const dir = path.join(parent, name);
  await mkdir(dir, { recursive: true });
  await sh("git", ["-C", dir, "init", "--quiet", "-b", "main"]);
  if (remote) await sh("git", ["-C", dir, "remote", "add", "origin", remote]);
  return dir;
}

describe("checkoutPath", () => {
  it("takes a full path, or one that starts with ~, and nothing relative", () => {
    expect(checkoutPath("/Users/me/code/app")).toBe("/Users/me/code/app");
    expect(checkoutPath("  /Users/me/code/app  ")).toBe("/Users/me/code/app");
    expect(checkoutPath("~/code/app", "/Users/me")).toBe("/Users/me/code/app");
    expect(checkoutPath("~", "/Users/me")).toBe("/Users/me");
    for (const bad of ["code/app", "./app", "../app", "app", "~me/app", ""]) {
      expect(() => checkoutPath(bad, "/Users/me"), bad).toThrowError(expect.objectContaining({ code: "project-invalid", message: expect.stringContaining("full path") }));
    }
  });
});

describe("POST /api/projects", () => {
  it("registers a git checkout like `factory project add` does, and says where the checkout is", async () => {
    const dir = await checkout("acme-web");
    const res = await call("POST", "/api/projects", { path: dir });
    expect(res.status).toBe(201);
    expect(res.json.project).toMatchObject({ name: "acme-web", remote: "git@github.com:acme/acme-web.git", default_branch: "main" });
    expect(res.json.checkout).toBe(await realpath(dir));
    expect((await listProjects(home)).map((p) => p.name)).toEqual(["acme-web"]);
    expect((await call("GET", "/api/projects")).json.checkouts["acme-web"]).toBe(await realpath(dir));
  });

  it("uses the name it is given, and the folder's name when the field is left blank", async () => {
    const dir = await checkout("some-folder");
    expect((await call("POST", "/api/projects", { path: dir, name: "  storefront " })).json.project.name).toBe("storefront");
    expect((await call("POST", "/api/projects", { path: dir, name: "   " })).json.project.name).toBe("some-folder");
    expect((await call("POST", "/api/projects", { path: dir, name: "" })).json.project.name).toBe("some-folder");
  });

  it("finds a checkout by a path that starts with ~", async () => {
    const before = process.env.HOME;
    process.env.HOME = base;
    try {
      await checkout("app", "git@github.com:acme/app.git", path.join(base, "code"));
      const res = await call("POST", "/api/projects", { path: "~/code/app" });
      expect(res.status).toBe(201);
      expect(res.json.checkout).toBe(await realpath(path.join(base, "code", "app")));
    } finally {
      process.env.HOME = before;
    }
  });

  it("registers the same checkout again without making a second project", async () => {
    const dir = await checkout("acme-web");
    await call("POST", "/api/projects", { path: dir });
    expect((await call("POST", "/api/projects", { path: dir })).status).toBe(201);
    expect(await listProjects(home)).toHaveLength(1);
  });

  it("keeps a password in a remote address out of the project, and out of the answer", async () => {
    const dir = await checkout("private", "https://someone:ghp_secretsecretsecret@github.com/acme/private.git");
    const res = await call("POST", "/api/projects", { path: dir });
    expect(res.status).toBe(201);
    expect(res.json.project.remote).toBe("https://github.com/acme/private.git");
    expect(JSON.stringify(res.json)).not.toContain("secretsecret");
  });

  it("says what is wrong, in words, and registers nothing, for a path that is not a usable checkout", async () => {
    const notRepo = path.join(base, "plain-folder");
    await mkdir(notRepo);
    const noOrigin = await checkout("no-origin", null);
    const cases: [unknown, string][] = [
      [{ path: "code/app" }, "full path"],
      [{ path: path.join(base, "does-not-exist") }, "Not a folder"],
      [{ path: notRepo }, "is not a git repository, so it cannot be a project yet"],
      [{ path: noOrigin }, "no remote yet"],
      [{ path: await checkout("ok"), name: "bad name!" }, "Cannot use"],
    ];
    for (const [body, message] of cases) {
      const res = await call("POST", "/api/projects", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error, JSON.stringify(body)).toContain(message);
    }
    expect(await listProjects(home)).toEqual([]);
  });

  it("refuses a name that another repository already has, and leaves that project as it was", async () => {
    await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/other.git" });
    const dir = await checkout("acme-web");
    const res = await call("POST", "/api/projects", { path: dir });
    expect(res.status).toBe(400);
    expect(res.json.error).toContain("already exists");
    expect((await listProjects(home))[0]?.remote).toBe("git@github.com:acme/other.git");
  });

  it("refuses a body it does not know, an empty path and a path that is far too long", async () => {
    const dir = await checkout("acme-web");
    for (const body of [{}, { path: "" }, { path: dir, extra: 1 }, { path: 5 }, { path: "a".repeat(5000) }, { path: dir, name: "x".repeat(101) }, "not json"]) {
      const res = await call("POST", "/api/projects", body);
      expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      // Turned away for what it is, before anything looked at the disk or at git.
      expect(res.json.error, JSON.stringify(body).slice(0, 40)).toBe("invalid request body");
    }
    expect(await listProjects(home)).toEqual([]);
  });
});

describe("missions setup", () => {
  it("tells the screen what it would fetch and from where", async () => {
    const res = await call("GET", "/api/missions");
    expect(res.json.firstmate).toEqual({ repo: FIRSTMATE_REPO, commit: FIRSTMATE_PINNED, root: home.resolve(".tools", "firstmate") });
    expect(res.json.firstmate.repo).toMatch(/^https:\/\/github\.com\//);
  });

  it("fetches firstmate only when it is told the user understood, and says what it fetched", async () => {
    const res = await call("POST", "/api/missions/setup", { acknowledge: true });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ commit: "2f000eb", installed: true, atVerifiedCommit: true });
    expect(installs).toBe(1);
  });

  it("does nothing for anything that is not a plain yes", async () => {
    for (const body of [{}, { acknowledge: false }, { acknowledge: "true" }, { acknowledge: 1 }, { acknowledge: true, repo: "https://evil.example/x" }, "not json"]) {
      expect((await call("POST", "/api/missions/setup", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(installs).toBe(0);
  });

  it("starts one fetch for two requests that arrive together, and can fetch again once that is over", async () => {
    let release: () => void = () => undefined;
    installResult = () => new Promise((resolve) => (release = () => resolve({ root: "/x", commit: "2f000eb", installed: true, atVerifiedCommit: true })));
    const first = call("POST", "/api/missions/setup", { acknowledge: true });
    const second = call("POST", "/api/missions/setup", { acknowledge: true });
    await new Promise((r) => setTimeout(r, 50));
    release();
    expect([(await first).status, (await second).status]).toEqual([200, 200]);
    expect(installs).toBe(1);

    installResult = async () => ({ root: "/x", commit: "2f000eb", installed: false, atVerifiedCommit: true });
    expect((await call("POST", "/api/missions/setup", { acknowledge: true })).json.installed).toBe(false);
    expect(installs).toBe(2);
  });

  it("reports a failed fetch, and is not stuck afterwards", async () => {
    installResult = async () => {
      throw new FactoryError("mission-failed", "git clone failed: could not resolve host");
    };
    const failed = await call("POST", "/api/missions/setup", { acknowledge: true });
    expect(failed.status).toBe(502);
    expect(failed.json).toMatchObject({ code: "mission-failed", error: expect.stringContaining("could not resolve host") });

    installResult = async () => ({ root: "/x", commit: "2f000eb", installed: true, atVerifiedCommit: true });
    expect((await call("POST", "/api/missions/setup", { acknowledge: true })).status).toBe(200);
  });
});
