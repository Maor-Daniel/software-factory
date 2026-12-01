import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryHome, PipelineService, ProgramService, type Run, saveProject, setLocalPath } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
let base: string;
let app: ReturnType<typeof createApp>;

const chunk = (id: string, depends_on: string[] = []) => ({ id, title: `T ${id}`, spec: `Do ${id}`, acceptance: ["works"], depends_on });
const PLAN = [chunk("a"), chunk("b", ["a"]), chunk("c", ["a"])];
// A stand-in for the model, so no test of this API starts the real program.
const exec: Run = async () => ({ code: 0, stdout: JSON.stringify({ is_error: false, structured_output: { chunks: PLAN } }), stderr: "" });

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-programs-api-"));
  const home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await setLocalPath(home, "acme-web", path.join(base, "code"));
  const pipeline = new PipelineService({ home, runner: { preflight: async () => [] } as never, globalSkillsDir: path.join(base, "skills") });
  const programs = new ProgramService({ home, pipeline, exec });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, pipeline, programs });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function call(method: string, url: string, body?: object, authed = true) {
  const res = await app.request(url, {
    method,
    headers: { host: HOST, ...(authed ? { authorization: `Bearer ${TOKEN}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

describe("programs API", () => {
  it("needs the token", async () => {
    expect((await call("GET", "/api/programs", undefined, false)).status).toBe(401);
  });

  it("creates, breaks down, edits, approves and lists a program", async () => {
    const made = await call("POST", "/api/programs", { project: "acme-web", title: "Big", goal: "Do it" });
    expect(made.status).toBe(201);
    const id = made.json.program.id as string;
    expect((await call("POST", `/api/programs/${id}/chunks/a/launch`)).status).toBe(409);

    const split = await call("POST", `/api/programs/${id}/decompose`);
    expect(split.json.chunks.map((c: any) => [c.id, c.status])).toEqual([["a", "ready"], ["b", "not-ready"], ["c", "not-ready"]]);

    const v = split.json.program.version as number;
    expect((await call("PUT", `/api/programs/${id}/chunks`, { version: v + 3, chunks: PLAN })).status).toBe(409);
    expect((await call("PUT", `/api/programs/${id}/chunks`, { version: v, chunks: [chunk("a", ["b"]), chunk("b", ["a"])] })).json.error).toMatch(/circle/);
    const saved = await call("PUT", `/api/programs/${id}/chunks`, { version: v, chunks: [...PLAN, chunk("d", ["b", "c"])] });
    expect(saved.json.chunks).toHaveLength(4);

    expect((await call("POST", `/api/programs/${id}/approve`, { version: saved.json.program.version })).json.program.status).toBe("approved");
    expect((await call("POST", `/api/programs/${id}/chunks/b/launch`)).status).toBe(409);
    expect((await call("POST", `/api/programs/${id}/chunks/zz/launch`)).status).toBe(404);

    const list = await call("GET", "/api/programs?project=acme-web");
    expect(list.json.programs).toHaveLength(1);
    expect(list.json.programs[0].counts.ready).toBe(1);
    expect((await call("GET", "/api/programs/pg-00000000")).status).toBe(404);
    expect((await call("DELETE", `/api/programs/${id}`)).status).toBe(200);
    expect((await call("GET", `/api/programs/${id}`)).status).toBe(404);
  });
});
