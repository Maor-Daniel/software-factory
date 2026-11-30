import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryHome, createUrlReference, createFileReference } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_JSON_BYTES, UI_CSP, createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels")]);

let base: string;
let home: FactoryHome;
let web: string;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-security-"));
  home = await FactoryHome.init(path.join(base, "home"));
  web = path.join(base, "web");
  await mkdir(web, { recursive: true });
  await writeFile(path.join(web, "index.html"), "<!doctype html><title>x</title>");
  await writeFile(path.join(web, "app.js"), "console.log(1)");
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], webRoot: web, supervisorStatus: () => null });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const bearer = { authorization: `Bearer ${TOKEN}` };

/** Every route that carries data: the ones registered under /api, with a placeholder where a parameter goes. */
function apiRoutes() {
  const seen = new Set<string>();
  const out: { method: string; url: string }[] = [];
  for (const r of app.routes) {
    if (!r.path.startsWith("/api/") || r.method === "ALL") continue;
    const url = r.path.replace(/:[A-Za-z]+/g, "x");
    const key = `${r.method} ${url}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ method: r.method, url });
    }
  }
  return out;
}

describe("every route of the API", () => {
  it("is found by walking the app, so a route added later is held to the same rules", () => {
    const routes = apiRoutes().map((r) => `${r.method} ${r.url}`);
    expect(routes.length).toBeGreaterThanOrEqual(55);
    for (const known of ["GET /api/health", "GET /api/events", "POST /api/items/x/approve", "PUT /api/claude/item", "DELETE /api/references/x", "POST /api/references/upload", "GET /api/export/bundle", "PUT /api/settings"]) {
      expect(routes, known).toContain(known);
    }
  });

  it("needs the token, whatever the method, and says nothing about the thing it was asked for", async () => {
    for (const { method, url } of apiRoutes()) {
      for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: `Basic ${TOKEN}` }, { authorization: `Bearer ${TOKEN} extra` }]) {
        const res = await app.request(url, { method, headers: { host: HOST, ...headers } });
        expect(res.status, `${method} ${url} ${JSON.stringify(headers)}`).toBe(401);
        expect(await res.json()).toEqual({ error: "unauthorized" });
      }
    }
  });

  it("refuses a Host that is not ours, even with the token, so DNS rebinding gets nothing", async () => {
    for (const { method, url } of apiRoutes()) {
      for (const host of ["evil.example", "127.0.0.1:9999", "127.0.0.1", ""]) {
        const res = await app.request(url, { method, headers: { host, ...bearer } });
        expect(res.status, `${method} ${url} host=${host}`).toBe(403);
      }
    }
  });

  it("refuses a foreign Origin, even with the token, so another web page cannot use it", async () => {
    for (const { method, url } of apiRoutes()) {
      for (const origin of ["https://evil.example", "http://127.0.0.1:9999", "null", "http://127.0.0.1:4400.evil.example"]) {
        const res = await app.request(url, { method, headers: { host: HOST, origin, ...bearer } });
        expect(res.status, `${method} ${url} origin=${origin}`).toBe(403);
      }
    }
  });

  it("is never cached, never sniffed and never framed", async () => {
    for (const { method, url } of apiRoutes().filter((r) => r.method === "GET" && !r.url.includes("/events") && !r.url.includes("/export/bundle"))) {
      const res = await app.request(url, { method, headers: { host: HOST, ...bearer } });
      expect(res.headers.get("cache-control"), url).toBe("no-store");
      expect(res.headers.get("x-content-type-options"), url).toBe("nosniff");
      expect(res.headers.get("x-frame-options"), url).toBe("DENY");
      expect(res.headers.get("referrer-policy"), url).toBe("no-referrer");
      expect(res.headers.get("cross-origin-resource-policy"), url).toBe("same-origin");
      expect(res.headers.get("access-control-allow-origin"), url).toBeNull();
    }
  });

  it("gives an error the same headers as an answer", async () => {
    for (const res of [await app.request("/api/health", { headers: { host: HOST } }), await app.request("/api/nope", { headers: { host: HOST, ...bearer } })]) {
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });
});

describe("the UI", () => {
  it("is held to a policy that allows its own files and blobs and nothing from anywhere else", async () => {
    const res = await app.request("/", { headers: { host: HOST } });
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toBe(UI_CSP);
    for (const directive of ["default-src 'self'", "script-src 'self'", "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "frame-src 'self' blob:", "img-src 'self' blob: data:"]) {
      expect(csp.split("; "), directive).toContain(directive);
    }
    // Nothing in it lets a script run from inline text or from another site.
    expect(csp).not.toMatch(/script-src[^;]*(unsafe-inline|unsafe-eval|\*|https?:)/);
    expect(csp).not.toMatch(/default-src[^;]*(\*|https?:)/);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(res.headers.get("permissions-policy")).toContain("camera=()");
  });

  it("gets the policy on a page of the app too, but a script file does not need one", async () => {
    expect((await app.request("/references", { headers: { host: HOST } })).headers.get("content-security-policy")).toBe(UI_CSP);
    const js = await app.request("/app.js", { headers: { host: HOST } });
    expect(js.headers.get("content-security-policy")).toBeNull();
    expect(js.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("a reference file", () => {
  it("keeps the stricter policy and cache rule its own route set", async () => {
    const up = await createFileReference(home, { name: "x.png", data: PNG });
    const res = await app.request(`/api/references/${up.id}/file`, { headers: { host: HOST, ...bearer } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });

  it("is not affected for a reference that has no file", async () => {
    const ref = await createUrlReference(home, { url: "https://example.com/" });
    expect((await app.request(`/api/references/${ref.id}/file`, { headers: { host: HOST, ...bearer } })).status).toBe(404);
  });
});

describe("request size", () => {
  const post = (url: string, body: string, headers: Record<string, string> = {}) => app.request(url, { method: "POST", headers: { host: HOST, ...bearer, ...headers }, body });

  it("refuses a JSON body over the limit before reading it, and accepts one under it", async () => {
    const big = JSON.stringify({ text: "x".repeat(MAX_JSON_BYTES + 1) });
    const refused = await post("/api/items", big, { "content-type": "application/json" });
    expect(refused.status).toBe(413);
    expect(await refused.json()).toMatchObject({ code: "request-too-large" });

    const small = await post("/api/items", JSON.stringify({ project: "nope", title: "t", idea: "i" }), { "content-type": "application/json" });
    expect(small.status).not.toBe(413);
  });

  it("holds a body without a length to the same limit", async () => {
    const chunk = new Uint8Array(256 * 1024).fill(120);
    const stream = new ReadableStream({
      pull(c) {
        c.enqueue(chunk);
      },
    });
    const res = await app.request("/api/items", { method: "POST", headers: { host: HOST, ...bearer, "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
  });

  it("leaves the upload route to its own, larger limit", async () => {
    const form = new FormData();
    form.set("file", new File([new Uint8Array(MAX_JSON_BYTES + 1024).fill(1)], "big.bin"));
    const res = await app.request("/api/references/upload", { method: "POST", headers: { host: HOST, ...bearer }, body: form });
    // Over the JSON limit and not refused for it: the route looked at the file and said it is not one it keeps.
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "reference-invalid" });
  });
});
