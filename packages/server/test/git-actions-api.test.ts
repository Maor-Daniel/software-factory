import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryError, FactoryHome, type GitActionsApi, saveProject, setLocalPath } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);

let base: string;
let home: FactoryHome;
let calls: { method: string; args: unknown[] }[];
let fail: Error | null;
let app: ReturnType<typeof createApp>;

const PREVIEW = { folder: "/f", files: 3, sample: ["a"], nested: [], unscanned: 0, findings: [], big: [], tooMany: false, limit: 20000, identity: true, identityMaybe: false, hasGitignore: false, blocked: null };

function fakeActions(): GitActionsApi {
  const record = <T>(method: string, result: T) => async (...args: unknown[]): Promise<T> => {
    calls.push({ method, args });
    if (fail) throw fail;
    return result;
  };
  return {
    previewInit: record("previewInit", PREVIEW) as GitActionsApi["previewInit"],
    init: record("init", { root: "/f", branch: "main", commit: "abc1234", files: 3 }) as GitActionsApi["init"],
    createFolder: record("createFolder", { folder: "/f/x" }) as GitActionsApi["createFolder"],
    githubStatus: record("githubStatus", { available: true, login: "octocat", orgs: ["MoveoTech"], problem: null }) as GitActionsApi["githubStatus"],
    createRepo: record("createRepo", { owner: "octocat", name: "x", url: "https://github.com/octocat/x.git" }) as GitActionsApi["createRepo"],
    push: record("push", { remote: "https://github.com/octocat/x.git", branch: "main", commits: 2 }) as GitActionsApi["push"],
    identity: record("identity", { name: "Ada", email: "ada@example.com" }) as GitActionsApi["identity"],
    setIdentity: record("setIdentity", { name: "Ada", email: "ada@example.com" }) as GitActionsApi["setIdentity"],
    setupCredentials: record("setupCredentials", { output: "Configured" }) as GitActionsApi["setupCredentials"],
  };
}

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-git-actions-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  calls = [];
  fail = null;
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, gitActions: fakeActions() });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function call(method: string, url: string, json?: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }, application = app) {
  const res = await application.request(url, {
    method,
    headers: { host: HOST, ...headers, ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : typeof json === "string" ? json : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}
const YES = { acknowledge: true };
const NOT_A_YES = [{}, { acknowledge: false }, { acknowledge: "true" }, { acknowledge: 1 }, "not json", []];

describe("GET /api/git/init-preview", () => {
  it("asks for the preview of the folder it names, and answers with it", async () => {
    const res = await call("GET", `/api/git/init-preview?path=${encodeURIComponent("/Users/me/RA_TOOL")}`);
    expect(res).toEqual({ status: 200, json: PREVIEW });
    expect(calls).toEqual([{ method: "previewInit", args: ["/Users/me/RA_TOOL"] }]);
  });

  it("takes a path that starts with ~, and refuses one that is not a full path", async () => {
    const before = process.env.HOME;
    process.env.HOME = "/Users/someone";
    try {
      await call("GET", `/api/git/init-preview?path=${encodeURIComponent("~/code/app")}`);
      expect(calls[0]?.args).toEqual(["/Users/someone/code/app"]);
    } finally {
      process.env.HOME = before;
    }
    const rel = await call("GET", `/api/git/init-preview?path=${encodeURIComponent("code/app")}`);
    expect(rel.status).toBe(400);
    expect(rel.json.error).toContain("full path of the folder");
    expect(calls).toHaveLength(1);
  });

  it("refuses a missing path, an extra query and a path that is far too long", async () => {
    for (const url of ["/api/git/init-preview", "/api/git/init-preview?path=", `/api/git/init-preview?path=${encodeURIComponent("/x")}&x=1`, `/api/git/init-preview?path=${"a".repeat(5000)}`]) {
      const res = await call("GET", url);
      expect(res.status, url.slice(0, 50)).toBe(400);
      expect(res.json.error).toBe("invalid request body");
    }
    expect(calls).toEqual([]);
  });
});

describe("POST /api/git/init", () => {
  it("puts the folder it names under git and answers with what was committed", async () => {
    const res = await call("POST", "/api/git/init", { path: "/Users/me/RA_TOOL", ...YES });
    expect(res).toEqual({ status: 201, json: { root: "/f", branch: "main", commit: "abc1234", files: 3 } });
    expect(calls).toEqual([{ method: "init", args: ["/Users/me/RA_TOOL"] }]);
  });

  it("does nothing for anything that is not a plain yes, a path that is not full, or a body it does not know", async () => {
    for (const body of [...NOT_A_YES.map((b) => (typeof b === "object" && !Array.isArray(b) ? { path: "/x", ...b } : b)), { acknowledge: true }, { path: "", acknowledge: true }, { path: "/x", acknowledge: true, force: true }]) {
      expect((await call("POST", "/api/git/init", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call("POST", "/api/git/init", { path: "relative/dir", ...YES })).json.error).toContain("full path of the folder");
    expect(calls).toEqual([]);
  });

  it("passes on what went wrong with the status that says whose problem it is", async () => {
    const cases: [FactoryError, number][] = [
      [new FactoryError("git-refused", "Something that looks like a secret was found"), 409],
      [new FactoryError("git-failed", "git init failed"), 502],
      [new FactoryError("folder-not-found", "Not a folder: /x"), 404],
    ];
    for (const [err, status] of cases) {
      fail = err;
      const res = await call("POST", "/api/git/init", { path: "/x", ...YES });
      expect(res.status, err.code).toBe(status);
      expect(res.json).toEqual({ error: err.message, code: err.code });
    }
  });
});

describe("GitHub", () => {
  it("says which accounts a repository can be created under", async () => {
    expect(await call("GET", "/api/github/owners")).toEqual({ status: 200, json: { available: true, login: "octocat", orgs: ["MoveoTech"], problem: null } });
  });

  it("creates the repository for the folder, owner and name it is given, and nothing else", async () => {
    const res = await call("POST", "/api/git/create-repo", { path: "/Users/me/RA_TOOL", owner: "octocat", name: "ra-tool", ...YES });
    expect(res.status).toBe(201);
    expect(res.json.url).toBe("https://github.com/octocat/x.git");
    expect(calls).toEqual([{ method: "createRepo", args: ["/Users/me/RA_TOOL", { owner: "octocat", name: "ra-tool" }] }]);
  });

  it("refuses a body that is not exactly that, and does not let the visibility be chosen", async () => {
    const ok = { path: "/x", owner: "o", name: "n", acknowledge: true };
    for (const body of [{ ...ok, acknowledge: false }, { ...ok, visibility: "public" }, { ...ok, private: false }, { path: "/x", owner: "o", acknowledge: true }, { path: "/x", name: "n", acknowledge: true }, { ...ok, owner: "" }, { ...ok, name: "n".repeat(201) }, "not json"]) {
      expect((await call("POST", "/api/git/create-repo", body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it("passes on a refusal and a failure with their statuses", async () => {
    fail = new FactoryError("git-refused", "A repository named octocat/x already exists. Pick another name.");
    expect((await call("POST", "/api/git/create-repo", { path: "/x", owner: "octocat", name: "x", ...YES })).status).toBe(409);
    fail = new FactoryError("git-failed", "GitHub did not create the repository");
    expect((await call("POST", "/api/git/create-repo", { path: "/x", owner: "octocat", name: "x", ...YES })).status).toBe(502);
  });
});

describe("POST /api/projects/:name/git/push", () => {
  async function project(checkout: boolean) {
    await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git", default_branch: "trunk" });
    if (checkout) await setLocalPath(home, "acme-web", path.join(base, "checkout"));
  }

  it("pushes the project's default branch from the project's checkout, whatever else is sent", async () => {
    await project(true);
    const res = await call("POST", "/api/projects/acme-web/git/push", YES);
    expect(res).toEqual({ status: 200, json: { remote: "https://github.com/octocat/x.git", branch: "main", commits: 2 } });
    // The address the project was added with goes along, so that a changed origin stops the push.
    expect(calls).toEqual([{ method: "push", args: [path.join(base, "checkout"), "trunk", "git@github.com:acme/web.git"] }]);
    // The branch and the folder are not the caller's to name.
    for (const body of [{ ...YES, branch: "other" }, { ...YES, path: "/etc" }, { ...YES, force: true }]) {
      expect((await call("POST", "/api/projects/acme-web/git/push", body)).status).toBe(400);
    }
    expect(calls).toHaveLength(1);
  });

  it("does nothing for anything that is not a plain yes", async () => {
    await project(true);
    for (const body of NOT_A_YES) expect((await call("POST", "/api/projects/acme-web/git/push", body)).status, JSON.stringify(body)).toBe(400);
    expect((await call("POST", "/api/projects/acme-web/git/push")).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("says a project it does not know, or one with no checkout here, and pushes nothing", async () => {
    expect(await call("POST", "/api/projects/nope/git/push", YES)).toMatchObject({ status: 400, json: { code: "project-invalid", error: expect.stringContaining("Unknown project: nope") } });
    await project(false);
    expect(await call("POST", "/api/projects/acme-web/git/push", YES)).toMatchObject({ status: 400, json: { code: "project-invalid", error: expect.stringContaining("no checkout on this machine") } });
    expect(calls).toEqual([]);
  });

  it("passes on a refusal and a failure with their statuses", async () => {
    await project(true);
    fail = new FactoryError("git-refused", "origin already has trunk");
    expect((await call("POST", "/api/projects/acme-web/git/push", YES)).status).toBe(409);
    fail = new FactoryError("git-failed", "The push failed");
    expect((await call("POST", "/api/projects/acme-web/git/push", YES)).status).toBe(502);
  });
});

describe("identity and sign-in", () => {
  it("reads and sets the git name and email", async () => {
    expect(await call("GET", "/api/git/identity")).toEqual({ status: 200, json: { name: "Ada", email: "ada@example.com" } });
    const res = await call("POST", "/api/git/identity", { name: "Ada", email: "ada@example.com", ...YES });
    expect(res.status).toBe(200);
    expect(calls.at(-1)).toEqual({ method: "setIdentity", args: [{ name: "Ada", email: "ada@example.com" }] });
  });

  it("does nothing for anything that is not a plain yes, or a body it does not know", async () => {
    const ok = { name: "Ada", email: "ada@example.com", acknowledge: true };
    for (const body of [{ ...ok, acknowledge: false }, { name: "Ada", email: "a@b.co" }, { ...ok, scope: "local" }, { ...ok, name: "x".repeat(301) }, { ...ok, email: "x".repeat(401) }, { name: 1, email: "a@b.co", acknowledge: true }, "not json"]) {
      expect((await call("POST", "/api/git/identity", body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it("passes on a refusal for a name or email that is not one", async () => {
    fail = new FactoryError("git-refused", "Give an email address such as you@example.com.");
    expect(await call("POST", "/api/git/identity", { name: "Ada", email: "nope", ...YES })).toMatchObject({ status: 409, json: { code: "git-refused" } });
  });

  it("sets up git's sign-in to GitHub, only on a plain yes", async () => {
    for (const body of NOT_A_YES) expect((await call("POST", "/api/git/credentials", body)).status, JSON.stringify(body)).toBe(400);
    expect(calls).toEqual([]);
    expect(await call("POST", "/api/git/credentials", YES)).toEqual({ status: 200, json: { output: "Configured" } });
    expect(calls).toEqual([{ method: "setupCredentials", args: [] }]);
  });
});

describe("all of them", () => {
  it("need the token, and are turned away from another host, and do nothing without both", async () => {
    const routes: [string, string, unknown][] = [
      ["GET", "/api/git/init-preview?path=%2Fx", undefined],
      ["POST", "/api/git/init", { path: "/x", ...YES }],
      ["GET", "/api/github/owners", undefined],
      ["POST", "/api/git/create-repo", { path: "/x", owner: "o", name: "n", ...YES }],
      ["POST", "/api/projects/acme-web/git/push", YES],
      ["GET", "/api/git/identity", undefined],
      ["POST", "/api/git/identity", { name: "A", email: "a@b.co", ...YES }],
      ["POST", "/api/git/credentials", YES],
      ["POST", "/api/projects/new", { name: "x", parent: "/x", owner: "o", ...YES }],
    ];
    for (const [method, url, body] of routes) {
      expect((await call(method, url, body, {})).status, url).toBe(401);
      expect((await call(method, url, body, { authorization: "Bearer wrong" })).status, url).toBe(401);
      expect((await call(method, url, body, { host: "evil.example", authorization: `Bearer ${TOKEN}` })).status, url).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  it("are wired to real ones when none are given, which can look at a real folder without changing it", async () => {
    const plain = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null });
    const dir = path.join(base, "real-project");
    await mkdir(dir);
    await writeFile(path.join(dir, "a.txt"), "hello\n");
    const res = await call("GET", `/api/git/init-preview?path=${encodeURIComponent(dir)}`, undefined, { authorization: `Bearer ${TOKEN}` }, plain);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ folder: await realpath(dir), files: 1, blocked: null, findings: [] });
    expect(await readdir(dir)).toEqual(["a.txt"]);
  });
});
