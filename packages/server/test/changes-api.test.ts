import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChangesService, type ExecFn, FactoryHome, GithubClient, saveProject } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventHub, createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`../../../fixtures/${name}`, import.meta.url)), "utf8");
const PULLS = fixture("gh-pr-list.json");
const FILES = fixture("gh-pr-files.json");

let base: string;
let home: FactoryHome;
let calls: string[][];
let app: ReturnType<typeof createApp>;
let hub: EventHub;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-changes-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await saveProject(home, { name: "local-only", remote: "/srv/git/local.git" });
  calls = [];
  const exec: ExecFn = async (_f, args) => {
    calls.push(args);
    return { code: 0, stdout: args[0] === "pr" ? PULLS : FILES, stderr: "" };
  };
  hub = new EventHub();
  const changes = new ChangesService({ home, github: new GithubClient({ exec }), publish: (e) => hub.publish({ type: e.type, data: e.data }) });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], hub, changes, supervisorStatus: () => null });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function call(method: string, url: string, json?: unknown, authed = true) {
  const res = await app.request(url, {
    method,
    headers: { host: HOST, ...(authed ? { authorization: `Bearer ${TOKEN}` } : {}), ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}

describe("changes API", () => {
  it("needs the token", async () => {
    for (const [method, url] of [["GET", "/api/changes"], ["GET", "/api/changes/acme-web/6"], ["POST", "/api/changes/refresh"]] as const) {
      expect((await call(method, url, method === "POST" ? {} : undefined, false)).status, url).toBe(401);
    }
  });

  it("answers from the cache at once, and tells open pages when GitHub has answered", async () => {
    const updates: unknown[] = [];
    hub.subscribe((e) => e.type === "changes.updated" && updates.push(e.data));

    const first = await call("GET", "/api/changes?project=acme-web");
    expect(first.status).toBe(200);
    expect(first.json.projects).toEqual([expect.objectContaining({ name: "acme-web", repo: "acme/web", pulls: expect.objectContaining({ state: "never" }) })]);
    await new Promise((r) => setTimeout(r, 50)); // the background fetch

    expect(updates).toEqual([{ project: "acme-web" }]);
    const second = await call("GET", "/api/changes?project=acme-web&state=merged");
    expect(second.json.projects[0].pulls.state).toBe("ok");
    expect(second.json.pulls).toEqual([expect.objectContaining({ number: 6, state: "merged", project: "acme-web", url: "https://github.com/acme/web/pull/6", intent: expect.objectContaining({ source: "pr" }) })]);
  });

  it("refuses a query or an address it does not know", async () => {
    for (const bad of ["state=everything", "limit=0", "limit=999", "limit=abc", "project="]) {
      expect((await call("GET", `/api/changes?${bad}`)).status, bad).toBe(400);
    }
    for (const bad of ["acme-web/0", "acme-web/abc", "acme-web/-1", "acme-web/1.5", "-bad/1"]) {
      expect((await call("GET", `/api/changes/${bad}`)).status, bad).toBe(400);
    }
    expect((await call("GET", "/api/changes?project=nope")).json).toMatchObject({ code: "project-invalid" });
  });

  it("gives the files of a pull request, and a clean 404 for one it has not read", async () => {
    await call("POST", "/api/changes/refresh", { project: "acme-web" });
    const res = await call("GET", "/api/changes/acme-web/6");
    expect(res.status).toBe(200);
    expect(res.json.pull).toMatchObject({ number: 6, project: "acme-web" });
    expect(res.json.files).toEqual([expect.objectContaining({ filename: "README", additions: 1, deletions: 1, patch: expect.stringContaining("+Hello World!") })]);
    expect(res.json).toMatchObject({ truncated: false, files_error: null });

    const missing = await call("GET", "/api/changes/acme-web/424242");
    expect(missing.status).toBe(404);
    expect(missing.json).toMatchObject({ code: "pull-not-found" });
    expect((await call("GET", "/api/changes/local-only/6")).status).toBe(404);
    expect((await call("GET", "/api/changes/nope/6")).json).toMatchObject({ code: "project-invalid" });
  });

  it("refreshes on request, even right after a fetch, and returns the new list", async () => {
    await call("POST", "/api/changes/refresh", { project: "acme-web" });
    const res = await call("POST", "/api/changes/refresh", { project: "acme-web" });
    expect(res.status).toBe(200);
    expect(calls.filter((c) => c[0] === "pr")).toHaveLength(2);
    expect(res.json.pulls).toHaveLength(3);
    expect((await call("POST", "/api/changes/refresh", { project: "acme-web", extra: 1 })).status).toBe(400);
  });

  it("says a project that is not on github.com has no pull requests, without asking GitHub", async () => {
    const res = await call("POST", "/api/changes/refresh", { project: "local-only" });
    expect(res.json.projects[0]).toMatchObject({ repo: null, pulls: { state: "no-github" } });
    expect(calls).toEqual([]);
  });
});
