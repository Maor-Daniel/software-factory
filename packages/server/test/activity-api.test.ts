import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ActivityService, type ExecFn, FactoryHome, GithubClient, appendStageEvents, createItem, saveProject } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventHub, createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const RUNS = readFileSync(fileURLToPath(new URL("../../../fixtures/gh-run-list.with-titles.json", import.meta.url)), "utf8");

let base: string;
let home: FactoryHome;
let calls: string[][];
let app: ReturnType<typeof createApp>;
let hub: EventHub;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-activity-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await saveProject(home, { name: "local-only", remote: "/srv/git/local.git" });
  calls = [];
  const exec: ExecFn = async (_f, args) => {
    calls.push(args);
    return { code: 0, stdout: RUNS, stderr: "" };
  };
  hub = new EventHub();
  const activity = new ActivityService({ home, github: new GithubClient({ exec }), publish: (e) => hub.publish({ type: e.type, data: e.data }) });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], hub, activity, supervisorStatus: () => null });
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

describe("activity API", () => {
  it("needs the token", async () => {
    expect((await call("GET", "/api/activity", undefined, false)).status).toBe(401);
    expect((await call("POST", "/api/activity/refresh", {}, false)).status).toBe(401);
  });

  it("answers from the cache at once, and tells open pages when GitHub has answered", async () => {
    const updates: unknown[] = [];
    hub.subscribe((e) => e.type === "activity.updated" && updates.push(e.data));

    const first = await call("GET", "/api/activity?project=acme-web");
    expect(first.status).toBe(200);
    expect(first.json.projects).toEqual([expect.objectContaining({ name: "acme-web", repo: "acme/web", ci: expect.objectContaining({ state: "never" }) })]);
    // The background fetch: wait for it to say so, however busy the machine is.
    for (let i = 0; i < 500 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 10));

    expect(updates).toEqual([{ project: "acme-web" }]);
    const second = await call("GET", "/api/activity?project=acme-web");
    expect(second.json.projects[0].ci.state).toBe("ok");
    expect(second.json.events.some((e: any) => e.source === "ci" && e.title === "CI passed")).toBe(true);
  });

  it("filters by source and limit, and refuses values it does not know", async () => {
    const it = await createItem(home, { project: "acme-web", title: "Add login", idea: "Sign in." });
    await appendStageEvents(home, it, [{ type: "stage.status", stage: "plan", status: "running", detail: "Scout is writing the plan" }]);

    const factory = await call("GET", "/api/activity?source=factory");
    expect(factory.json.events.every((e: any) => e.source === "factory")).toBe(true);
    expect(calls).toEqual([]); // the factory's own events never ask GitHub
    expect((await call("GET", "/api/activity?source=factory&limit=1")).json.events).toHaveLength(1);

    for (const bad of ["source=everything", "limit=0", "limit=9999", "limit=abc", "project="]) {
      expect((await call("GET", `/api/activity?${bad}`)).status, bad).toBe(400);
    }
    expect((await call("GET", "/api/activity?project=nope")).json).toMatchObject({ code: "project-invalid" });
  });

  it("refreshes on request, even right after a fetch, and returns the new timeline", async () => {
    await call("POST", "/api/activity/refresh", { project: "acme-web" });
    const res = await call("POST", "/api/activity/refresh", { project: "acme-web" });
    expect(res.status).toBe(200);
    expect(calls.filter((c) => c[0] === "run")).toHaveLength(2);
    expect(res.json.projects[0].ci.state).toBe("ok");
    expect(res.json.events.length).toBeGreaterThan(0);
  });

  it("refuses a refresh body it does not know", async () => {
    expect((await call("POST", "/api/activity/refresh", { project: "acme-web", extra: 1 })).status).toBe(400);
  });

  it("says a project that is not on github.com has no runs, without asking GitHub", async () => {
    const res = await call("POST", "/api/activity/refresh", { project: "local-only" });
    expect(res.json.projects[0]).toMatchObject({ repo: null, ci: { state: "no-github" } });
    expect(calls).toEqual([]);
  });
});
