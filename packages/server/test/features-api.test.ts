import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryHome, FeaturesService, PipelineService, type Run, runCommand, saveProject, setLocalPath } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
let base: string;
let app: ReturnType<typeof createApp>;
let created: string[];

const TREE = { features: [{ title: "Sign in", summary: "Users sign in.", paths: ["src"], children: [] }] };
const FINDINGS = { scope: "s", findings: [{ severity: "high", title: "T", evidence: "src/a.ts:1", why: "w", fix: "f" }] };
const INTENT = { goal: "Users sign in.", questions: [{ question: "Who signs in?", guess: "Staff" }] };
let release: () => void;
let gate: Promise<void>;

// A stand-in for the model and for git's neighbours, so no test of this API starts the real program.
const exec: Run = async (bin, args, o) => {
  if (bin === "git") return runCommand(bin, args, o);
  const input = o.input ?? "";
  if (input.startsWith("Map")) await gate;
  const answer = input.startsWith("Map") ? TREE : input.startsWith("Work out") ? INTENT : FINDINGS;
  return { code: 0, stdout: JSON.stringify({ is_error: false, structured_output: answer }), stderr: "" };
};

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-features-api-"));
  gate = new Promise((r) => (release = r));
  created = [];
  const home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  const code = path.join(base, "code");
  await mkdir(path.join(code, "src"), { recursive: true });
  await writeFile(path.join(code, "src", "a.ts"), "x\n");
  const git = (...a: string[]) => execFileSync("git", ["-C", code, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "i");
  await setLocalPath(home, "acme-web", code);
  const pipeline = new PipelineService({ home, runner: { preflight: async () => [] } as never, globalSkillsDir: path.join(base, "skills") });
  const spy = { create: async (i: { title: string }) => (created.push(i.title), pipeline.create(i as never)), start: pipeline.start.bind(pipeline) };
  const features = new FeaturesService({ home, pipeline: spy as never, globalSkillsDir: path.join(base, "skills"), exec, listen: false });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, pipeline, features });
});
afterEach(async () => {
  release();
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

const until = async (ok: () => Promise<boolean>) => {
  for (let i = 0; i < 300 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 10));
};

describe("features API", () => {
  it("needs the token on every route", async () => {
    for (const [m, u] of [
      ["GET", "/api/features/acme-web"],
      ["POST", "/api/features/acme-web/detect"],
      ["PUT", "/api/features/acme-web/selection"],
      ["POST", "/api/features/acme-web/runs"],
      ["POST", "/api/features/acme-web/runs/fx-00000000/board"],
      ["POST", "/api/features/acme-web/runs/fx-00000000/intent/skip"],
      ["POST", "/api/features/acme-web/runs/fx-00000000/intent/retry"],
    ] as const) {
      expect((await call(m, u, m === "GET" ? undefined : {}, false)).status, `${m} ${u}`).toBe(401);
    }
  });

  it("detects, refuses a second detect while one runs, selects, reviews and never creates an item", async () => {
    expect((await call("GET", "/api/features/nope")).status).toBe(400);
    const first = await call("POST", "/api/features/acme-web/detect");
    expect(first.status).toBe(202);
    expect(first.json.detecting).toBe(true);
    expect((await call("POST", "/api/features/acme-web/detect")).status).toBe(409);
    release();
    await until(async () => (await call("GET", "/api/features/acme-web")).json.detecting === false);
    const state = (await call("GET", "/api/features/acme-web")).json;
    expect(state.detection.features.map((f: any) => f.id)).toEqual(["src"]);

    expect((await call("PUT", "/api/features/acme-web/selection", { ids: ["ghost"] })).status).toBe(409);
    expect((await call("PUT", "/api/features/acme-web/selection", { ids: "x" })).status).toBe(400);
    expect((await call("PUT", "/api/features/acme-web/selection", { ids: ["src"] })).json.detection.selected).toEqual(["src"]);
    expect((await call("POST", "/api/features/acme-web/runs", { ids: [] })).status).toBe(409);

    expect((await call("POST", "/api/features/acme-web/runs", { ids: ["src"], intent: "maybe" })).status).toBe(400);
    const run = await call("POST", "/api/features/acme-web/runs", { ids: ["src"], intent: "skip" });
    expect(run.status).toBe(201);
    expect(run.json.intent.status).toBe("skipped");
    await until(async () => (await call("GET", `/api/features/acme-web/runs/${run.json.id}`)).json.critiques[0].status === "done");
    const done = (await call("GET", `/api/features/acme-web/runs/${run.json.id}`)).json;
    expect(done.critiques[0].findings).toHaveLength(1);
    expect((await call("POST", `/api/features/acme-web/runs/${run.json.id}/retry/src`)).status).toBe(409);
    expect((await call("GET", "/api/features/acme-web/runs/fx-ffffffff")).status).toBe(404);
    expect(created).toEqual([]);
  });

  it("asks about the goal first by default, waits for the person, and can skip the questions", async () => {
    release();
    await call("POST", "/api/features/acme-web/detect");
    await until(async () => (await call("GET", "/api/features/acme-web")).json.detecting === false);
    const run = await call("POST", "/api/features/acme-web/runs", { ids: ["src"] });
    expect(run.status).toBe(201);
    expect(run.json.intent.status).toBe("preparing");
    const url = `/api/features/acme-web/runs/${run.json.id}`;
    await until(async () => (await call("GET", url)).json.intent.status === "awaiting");
    const waiting = (await call("GET", url)).json;
    expect(waiting.intent.questions).toHaveLength(1);
    expect(waiting.critiques[0].status).toBe("pending");
    expect((await call("GET", "/api/features/acme-web")).json.runs[0].intent).toBe("awaiting");
    expect((await call("POST", `${url}/intent/retry`)).status).toBe(409);

    const skipped = await call("POST", `${url}/intent/skip`);
    expect(skipped.status).toBe(200);
    expect(skipped.json.intent.status).toBe("skipped");
    await until(async () => (await call("GET", url)).json.critiques[0].status === "done");
    expect((await call("POST", `${url}/intent/skip`)).status).toBe(409);
    expect(created).toEqual([]);
  });
});
