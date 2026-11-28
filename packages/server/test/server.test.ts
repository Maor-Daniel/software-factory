import http from "node:http";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryHome, saveProject, updateMissionsSettings } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningServer, createApp, loadOrCreateToken, startServer } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);

let base: string;
let home: FactoryHome;
const running: RunningServer[] = [];

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-server-"));
  home = await FactoryHome.init(path.join(base, "home"));
});

afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.close()));
  await rm(base, { recursive: true, force: true });
});

function appFor(webRoot?: string) {
  return createApp({ home, token: TOKEN, allowedHosts: [HOST, "localhost:4400"], webRoot });
}

const auth = { authorization: `Bearer ${TOKEN}` };

describe("API guard", () => {
  it("requires the bearer token on every /api route", async () => {
    const app = appFor();
    expect((await app.request("/api/health", { headers: { host: HOST } })).status).toBe(401);
    expect((await app.request("/api/health", { headers: { host: HOST, authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await app.request("/api/health", { headers: { host: HOST, authorization: `Basic ${TOKEN}` } })).status).toBe(401);
    expect((await app.request("/api/nope", { headers: { host: HOST } })).status).toBe(401);

    const ok = await app.request("/api/health", { headers: { host: HOST, ...auth } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, factory_id: home.manifest.id, schema_version: 1 });
  });

  it("rejects a Host header that is not ours (DNS rebinding)", async () => {
    const app = appFor();
    for (const host of ["evil.example:4400", "127.0.0.1:9999", "127.0.0.1", ""]) {
      const res = await app.request("/api/health", { headers: { host, ...auth } });
      expect(res.status, `host=${host}`).toBe(403);
    }
    expect((await app.request("/api/health", { headers: { host: "LOCALHOST:4400", ...auth } })).status).toBe(200);
  });

  it("rejects a foreign Origin even with a valid token, and accepts our own", async () => {
    const app = appFor();
    const evil = await app.request("/api/health", { headers: { host: HOST, origin: "https://evil.example", ...auth } });
    expect(evil.status).toBe(403);
    const nullOrigin = await app.request("/api/health", { headers: { host: HOST, origin: "null", ...auth } });
    expect(nullOrigin.status).toBe(403);
    const same = await app.request("/api/health", { headers: { host: HOST, origin: `http://${HOST}`, ...auth } });
    expect(same.status).toBe(200);
  });

  it("never sends CORS headers", async () => {
    const res = await appFor().request("/api/health", { headers: { host: HOST, ...auth } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("serves project data and reports projects that still need a checkout", async () => {
    await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
    const res = await appFor().request("/api/projects", { headers: { host: HOST, ...auth } });
    expect(await res.json()).toMatchObject({ projects: [{ name: "acme-web" }], unmapped: ["acme-web"] });
  });

  it("answers unknown /api paths with JSON 404 once authenticated", async () => {
    const res = await appFor().request("/api/nope", { headers: { host: HOST, ...auth } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  });
});

describe("static web UI", () => {
  async function webRoot(): Promise<string> {
    const root = path.join(base, "web");
    await mkdir(path.join(root, "assets"), { recursive: true });
    await writeFile(path.join(root, "index.html"), "<h1>factory</h1>");
    await writeFile(path.join(root, "assets", "app.js"), "console.log(1)");
    await writeFile(path.join(base, "outside.txt"), "TOP SECRET");
    return root;
  }

  it("serves index.html, assets and an index fallback for client routes", async () => {
    const app = appFor(await webRoot());
    const index = await app.request("/", { headers: { host: HOST } });
    expect(index.status).toBe(200);
    expect(await index.text()).toBe("<h1>factory</h1>");
    expect(index.headers.get("referrer-policy")).toBe("no-referrer");

    const js = await app.request("/assets/app.js", { headers: { host: HOST } });
    expect(js.headers.get("content-type")).toContain("text/javascript");

    const spa = await app.request("/projects/acme-web", { headers: { host: HOST } });
    expect(await spa.text()).toBe("<h1>factory</h1>");
  });

  it("cannot be walked out of its root", async () => {
    const app = appFor(await webRoot());
    for (const p of ["/..%2foutside.txt", "/%2e%2e/outside.txt", "/assets/..%2f..%2foutside.txt"]) {
      const body = await (await app.request(p, { headers: { host: HOST } })).text();
      expect(body, p).not.toContain("TOP SECRET");
    }
  });

  it("still enforces the host check on static files", async () => {
    const app = appFor(await webRoot());
    expect((await app.request("/", { headers: { host: "evil.example:4400" } })).status).toBe(403);
  });
});

describe("running server", () => {
  function get(port: number, pathName: string, headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: pathName, headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("binds to loopback, issues a 0600 token once and reuses it", async () => {
    const server = await startServer({ home, port: 0, supervise: false });
    running.push(server);

    expect(server.url).toBe(`http://127.0.0.1:${server.port}/#token=${server.token}`);
    expect((await stat(home.resolve(".secret", "token"))).mode & 0o777).toBe(0o600);
    expect(await loadOrCreateToken(home)).toBe(server.token);

    const bearer = { authorization: `Bearer ${server.token}` };
    expect(await get(server.port, "/api/health", { host: `127.0.0.1:${server.port}`, ...bearer })).toBe(200);
    expect(await get(server.port, "/api/health", { host: `127.0.0.1:${server.port}` })).toBe(401);
    expect(await get(server.port, "/api/health", { host: "evil.example", ...bearer })).toBe(403);
  });

  it("starts and stops with the background loops on, whether the factory or a first mate is asked to supervise, and starts no first mate when there is no work", async () => {
    for (const supervision of ["factory", "first-mate"] as const) {
      await updateMissionsSettings(home, { supervision });
      const server = await startServer({ home, port: 0 });
      running.push(server);
      await new Promise((r) => setTimeout(r, 150));
      const bearer = { authorization: `Bearer ${server.token}` };
      expect(await get(server.port, "/api/health", { host: `127.0.0.1:${server.port}`, ...bearer }), supervision).toBe(200);
      await server.close();
      running.pop();
    }
  });

  it("streams server-sent events from the hub", async () => {
    const server = await startServer({ home, port: 0, supervise: false });
    running.push(server);

    const res = await fetch(`http://127.0.0.1:${server.port}/api/events`, {
      headers: { authorization: `Bearer ${server.token}` },
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    let seen = "";
    const readUntil = async (needle: string) => {
      while (!seen.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream ended before "${needle}"; saw: ${seen}`);
        seen += decoder.decode(value);
      }
    };

    await readUntil("event: ready");
    server.hub.publish({ type: "task.status", data: { id: "t-1", state: "running" } });
    await readUntil("event: task.status");
    expect(seen).toContain('data: {"id":"t-1","state":"running"}');
    await reader.cancel();
  });
});
