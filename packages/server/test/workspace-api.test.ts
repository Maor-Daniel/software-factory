import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryHome } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
let base: string;
let app: ReturnType<typeof createApp>;
let home: FactoryHome;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-ws-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null });
});
afterEach(() => rm(base, { recursive: true, force: true }));

async function call(method: string, url: string, json?: unknown, opts: { authed?: boolean; host?: string } = {}) {
  const res = await app.request(url, {
    method,
    headers: { host: opts.host ?? HOST, ...(opts.authed === false ? {} : { authorization: `Bearer ${TOKEN}` }), ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}

describe("workspace API", () => {
  it("needs the token and the right host", async () => {
    for (const [m, u] of [["GET", "/api/workspace"], ["POST", "/api/workspace"], ["GET", "/api/workspace/n-00000000"], ["GET", "/api/search?q=a"]] as const) {
      expect((await call(m, u, undefined, { authed: false })).status).toBe(401);
      expect((await call(m, u, undefined, { host: "evil.example" })).status).toBe(403);
    }
  });

  it("round trips an entry, with links and a conflict", async () => {
    const made = await call("POST", "/api/workspace", { title: "Learn Rust", kind: "learning", tags: "rust", notes: "ownership" });
    expect(made.status).toBe(201);
    const id = made.json.entry.id as string;
    expect((await call("GET", "/api/workspace")).json.entries).toHaveLength(1);
    expect((await call("GET", `/api/workspace/${id}`)).json.entry.notes).toBe("ownership");
    const put = await call("PUT", `/api/workspace/${id}`, { status: "done", expected_updated_at: made.json.entry.updated_at });
    expect(put.json.entry.status).toBe("done");
    expect((await call("PUT", `/api/workspace/${id}`, { notes: "x", expected_updated_at: made.json.entry.updated_at })).status).toBe(409);
    expect((await call("POST", `/api/workspace/${id}/links`, { references: ["r-nope"] })).status).toBe(400);
    expect((await call("POST", `/api/workspace/${id}/links`, { projects: ["nope"] })).status).toBe(400);
    expect((await call("DELETE", `/api/workspace/${id}/links`, { projects: ["nope"] })).json.entry.links.projects).toEqual([]);
    expect((await call("DELETE", `/api/workspace/${id}`)).status).toBe(200);
    expect((await call("GET", `/api/workspace/${id}`)).status).toBe(404);
  });

  it("refuses a bad id, a stray field and a secret in the notes", async () => {
    expect((await call("GET", "/api/workspace/..%2Fx")).status).toBe(400);
    expect((await call("POST", "/api/workspace", { title: "a", surprise: 1 })).status).toBe(400);
    expect((await call("POST", "/api/workspace", { title: "a", notes: `ghp_${"a".repeat(40)}` })).status).toBe(400);
  });

  it("searches with the saved preferences, lets a request override them, and refuses bad parameters", async () => {
    await call("POST", "/api/workspace", { title: "Alpha research", notes: "zebra" });
    const hit = await call("GET", "/api/search?q=alpha");
    expect(hit.json.hits.map((h: any) => h.title)).toEqual(["Alpha research"]);
    expect((await call("GET", "/api/search?q=zebra&bodies=0")).json.hits).toEqual([]);
    expect((await call("GET", "/api/search?q=zebra&sources=workspace")).json.hits).toHaveLength(1);
    expect((await call("GET", "/api/search?q=")).status).toBe(400);
    expect((await call("GET", `/api/search?q=${"a".repeat(201)}`)).status).toBe(400);
    expect((await call("GET", "/api/search?q=a&limit=51")).status).toBe(400);
    expect((await call("GET", "/api/search?q=a&sources=secret")).status).toBe(400);
    await writeFile(home.resolve(".secret", "x.txt"), "needle");
    expect((await call("GET", "/api/search?q=needle")).json.hits).toEqual([]);
  });

  it("saves search preferences through the settings and rejects a stray one", async () => {
    const put = await call("PUT", "/api/settings", { search: { sort: "newest", limit: 5, sources: ["workspace"] } });
    expect(put.json.search).toMatchObject({ sort: "newest", limit: 5, sources: ["workspace"] });
    expect((await call("PUT", "/api/settings", { search: { harness: "x" } })).status).toBe(400);
  });
});
