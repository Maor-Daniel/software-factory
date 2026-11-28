import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryHome, WorkerService } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
let base: string;
let app: ReturnType<typeof createApp>;
let home: FactoryHome;
let workers: WorkerService;

// A stand-in for claude that answers at once and writes one file, so no test of this API starts the real program.
const FAKE = `#!/usr/bin/env node
require("node:fs").writeFileSync("note.md", "# From the worker\\n");
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done it", num_turns: 1, session_id: "s" }));
`;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-workers-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  const bin = path.join(base, "fake-claude");
  await writeFile(bin, FAKE);
  await chmod(bin, 0o755);
  workers = new WorkerService({ home, account: { home, configDir: path.join(base, "claude") }, globalSkillsDir: path.join(base, "skills"), bin });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, workers });
});
afterEach(async () => {
  await workers.shutdown();
  await rm(base, { recursive: true, force: true });
});

async function raw(method: string, url: string, json?: unknown, opts: { authed?: boolean; host?: string } = {}) {
  return app.request(url, {
    method,
    headers: { host: opts.host ?? HOST, ...(opts.authed === false ? {} : { authorization: `Bearer ${TOKEN}` }), ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
}
async function call(method: string, url: string, json?: unknown, opts: { authed?: boolean; host?: string } = {}) {
  const res = await raw(method, url, json, opts);
  return { status: res.status, json: (await res.json()) as any };
}
async function finished(id: string) {
  for (let i = 0; i < 200; i++) {
    const w = (await call("GET", `/api/workers/${id}`)).json.worker;
    if (w.status === "done" || w.status === "failed") return w;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("worker did not finish");
}

describe("workers API", () => {
  it("needs the token and the right host on every route", async () => {
    for (const [m, u] of [
      ["GET", "/api/workers/preflight"],
      ["GET", "/api/workspace/n-00000000/workers"],
      ["POST", "/api/workspace/n-00000000/workers"],
      ["GET", "/api/workers/wk-00000000"],
      ["GET", "/api/workers/wk-00000000/files/a.md"],
      ["POST", "/api/workers/wk-00000000/cancel"],
      ["POST", "/api/workers/wk-00000000/rerun"],
      ["DELETE", "/api/workers/wk-00000000"],
    ] as const) {
      expect((await call(m, u, undefined, { authed: false })).status, `${m} ${u}`).toBe(401);
      expect((await call(m, u, undefined, { host: "evil.example" })).status, `${m} ${u}`).toBe(403);
    }
  });

  it("runs a worker from start to download, then reruns and deletes it", async () => {
    const entry = (await call("POST", "/api/workspace", { title: "Notes", notes: "hi" })).json.entry;
    const made = await call("POST", `/api/workspace/${entry.id}/workers`, { preset: "ask", prompt: "What is this?" });
    expect(made.status).toBe(201);
    const w = await finished(made.json.worker.id);
    expect(w).toMatchObject({ status: "done", result: "done it", files: [{ path: "note.md", bytes: 18 }] });
    expect((await call("GET", `/api/workspace/${entry.id}/workers`)).json.workers).toHaveLength(1);

    const file = await raw("GET", `/api/workers/${w.id}/files/note.md`);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(file.headers.get("content-disposition")).toContain('filename="note.md"');
    expect(await file.text()).toBe("# From the worker\n");

    for (const bad of ["../worker.yaml", "%2e%2e/worker.yaml", "..%2fworker.yaml", "%2Fetc%2Fpasswd", "%zz", "nope.md"]) {
      expect((await raw("GET", `/api/workers/${w.id}/files/${bad}`)).status, bad).toBe(404);
    }

    const again = await call("POST", `/api/workers/${w.id}/rerun`);
    expect(again.status).toBe(201);
    expect(again.json.worker.id).not.toBe(w.id);
    await finished(again.json.worker.id);
    expect((await call("DELETE", `/api/workers/${w.id}`)).status).toBe(200);
    expect((await call("GET", `/api/workers/${w.id}`)).status).toBe(404);
  });

  it("refuses bad bodies and unknown things", async () => {
    const entry = (await call("POST", "/api/workspace", { title: "Notes" })).json.entry;
    const url = `/api/workspace/${entry.id}/workers`;
    expect((await call("POST", url, { prompt: "x", extra: 1 })).status).toBe(400);
    expect((await call("POST", url, { prompt: "x".repeat(40_001) })).status).toBe(400);
    expect((await call("POST", url, { prompt: " " })).json.code).toBe("worker-invalid");
    expect((await call("POST", url, { prompt: "x", preset: "nope" })).json.code).toBe("worker-invalid");
    expect((await call("POST", url, { prompt: "x", agent: "agent:none" })).json.code).toBe("worker-invalid");
    expect((await call("POST", "/api/workspace/n-00000000/workers", { prompt: "x" })).status).toBe(404);
    expect((await call("POST", "/api/workers/wk-00000000/cancel")).status).toBe(404);
    expect((await call("GET", "/api/workers/not-an-id")).status).toBe(404);
  });

  it("reports whether Claude Code can run workers", async () => {
    const p = (await call("GET", "/api/workers/preflight")).json;
    expect(p).toMatchObject({ ready: true, max_concurrent: 2, timeout_minutes: 20 });
  });

  it("deleting an entry removes its workers", async () => {
    const entry = (await call("POST", "/api/workspace", { title: "Notes" })).json.entry;
    const w = await finished((await call("POST", `/api/workspace/${entry.id}/workers`, { prompt: "go" })).json.worker.id);
    expect((await call("DELETE", `/api/workspace/${entry.id}`)).status).toBe(200);
    expect((await call("GET", `/api/workers/${w.id}`)).status).toBe(404);
  });
});
