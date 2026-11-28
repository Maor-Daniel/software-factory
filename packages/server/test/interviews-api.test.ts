import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EMPTY_BRIEF, FactoryHome, InterviewService, type Run, WorkerService } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
let base: string;
let app: ReturnType<typeof createApp>;
let interviews: InterviewService;
let workers: WorkerService;

const ANSWER = {
  reply: "Hello. Who is the audience?",
  stage: "frame",
  questions: [{ id: "q1", text: "Who is the audience?", options: ["Board", "You decide"] }],
  findings: [],
  brief: { ...EMPTY_BRIEF, purpose: "Show risks", audience: "Board", key_message: "Fix owners", outline: [{ title: "Risks", points: [], sources: [] }] },
};
// A stand-in for the model, so no test of this API starts the real program.
const exec: Run = async () => ({ code: 0, stdout: JSON.stringify({ is_error: false, result: JSON.stringify(ANSWER) }), stderr: "" });

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-interviews-api-"));
  const home = await FactoryHome.init(path.join(base, "home"));
  const account = { home, configDir: path.join(base, "claude") };
  workers = new WorkerService({ home, account, globalSkillsDir: path.join(base, "skills"), bin: "/nonexistent-claude" });
  interviews = new InterviewService({ home, account, globalSkillsDir: path.join(base, "skills"), workers, exec });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, workers, interviews });
});
afterEach(async () => {
  await interviews.shutdown();
  await workers.shutdown();
  await rm(base, { recursive: true, force: true });
});

async function raw(method: string, url: string, body?: FormData | object, opts: { authed?: boolean; host?: string } = {}) {
  const isForm = body instanceof FormData;
  return app.request(url, {
    method,
    headers: { host: opts.host ?? HOST, ...(opts.authed === false ? {} : { authorization: `Bearer ${TOKEN}` }), ...(body === undefined || isForm ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
}
async function call(method: string, url: string, body?: FormData | object, opts: { authed?: boolean; host?: string } = {}) {
  const res = await raw(method, url, body, opts);
  return { status: res.status, json: (await res.json()) as any };
}
async function idle(id: string) {
  for (let i = 0; i < 200; i++) {
    const v = (await call("GET", `/api/interviews/${id}`)).json.interview;
    if (v.status !== "thinking") return v;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("interview did not settle");
}
const upload = (entry: string, name: string, text: string) => {
  const form = new FormData();
  form.set("file", new File([text], name));
  return call("POST", `/api/workspace/${entry}/files`, form);
};

describe("interviews API", () => {
  it("needs the token and the right host on every route", async () => {
    for (const [m, u] of [
      ["GET", "/api/workspace/n-00000000/interviews"],
      ["POST", "/api/workspace/n-00000000/interviews"],
      ["GET", "/api/interviews/iv-00000000"],
      ["POST", "/api/interviews/iv-00000000/answer"],
      ["POST", "/api/interviews/iv-00000000/retry"],
      ["PUT", "/api/interviews/iv-00000000/brief"],
      ["POST", "/api/interviews/iv-00000000/cancel"],
      ["POST", "/api/interviews/iv-00000000/finish"],
      ["DELETE", "/api/interviews/iv-00000000"],
      ["GET", "/api/workspace/n-00000000/files"],
      ["POST", "/api/workspace/n-00000000/files"],
      ["DELETE", "/api/workspace/n-00000000/files/a.md"],
    ] as const) {
      expect((await call(m, u, undefined, { authed: false })).status, `${m} ${u}`).toBe(401);
      expect((await call(m, u, undefined, { host: "evil.example" })).status, `${m} ${u}`).toBe(403);
    }
  });

  it("accepts a PDF over the 2 MiB JSON limit", async () => {
    const entry = (await call("POST", "/api/workspace", { title: "Q3", kind: "presentation" })).json.entry;
    const form = new FormData();
    form.set("file", new File([Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(3 * 1024 * 1024)])], "risk.pdf"));
    const res = await call("POST", `/api/workspace/${entry.id}/files`, form);
    expect(res.status).toBe(201);
    expect(res.json.file.bytes).toBeGreaterThan(3 * 1024 * 1024);
  });

  it("runs an interview from start to the worker handoff", async () => {
    const entry = (await call("POST", "/api/workspace", { title: "Q3", kind: "presentation" })).json.entry;
    expect((await upload(entry.id, "risk.csv", "id,risk\n1,a\n")).status).toBe(201);
    expect((await call("GET", `/api/workspace/${entry.id}/files`)).json.files).toEqual([{ name: "risk.csv", bytes: 12 }]);

    const made = await call("POST", `/api/workspace/${entry.id}/interviews`, { goal: "Risks for the board" });
    expect(made.status).toBe(201);
    const id = made.json.interview.id;
    const first = await idle(id);
    expect(first).toMatchObject({ status: "idle", readiness: { ready: true } });
    expect((await call("GET", `/api/workspace/${entry.id}/interviews`)).json.interviews).toHaveLength(1);

    const answered = await call("POST", `/api/interviews/${id}/answer`, { picks: ["Board"], text: "" });
    expect(answered.status).toBe(202);
    await idle(id);
    expect((await call("POST", `/api/interviews/${id}/answer`, {})).status).toBe(400);
    expect((await call("PUT", `/api/interviews/${id}/brief`, { tone: "plain" })).json.interview.brief.tone).toBe("plain");
    expect((await call("PUT", `/api/interviews/${id}/brief`, { nope: 1 })).status).toBe(400);

    const done = await call("POST", `/api/interviews/${id}/finish`);
    expect(done.status).toBe(201);
    expect(done.json.worker).toMatchObject({ preset: "presentation", interview: id });
    expect(done.json.interview.worker).toBe(done.json.worker.id);

    expect((await call("DELETE", `/api/interviews/${id}`)).status).toBe(200);
    expect((await call("GET", `/api/interviews/${id}`)).status).toBe(404);
    // The entry goes with its interviews and files.
    expect((await call("DELETE", `/api/workspace/${entry.id}`)).status).toBe(200);
  });

  it("refuses the wrong things with the right status", async () => {
    const research = (await call("POST", "/api/workspace", { title: "R" })).json.entry;
    expect((await call("POST", `/api/workspace/${research.id}/interviews`, {})).status).toBe(400);
    expect((await call("POST", "/api/workspace/n-00000000/interviews", {})).status).toBe(404);
    expect((await call("POST", `/api/workspace/${research.id}/interviews`, { bogus: 1 })).status).toBe(400);
    const r = await upload(research.id, "plan.xlsx", "PK");
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/Export it as a PDF/);
    expect((await upload("n-00000000", "a.md", "x")).status).toBe(404);
    expect((await call("DELETE", `/api/workspace/${research.id}/files/none.md`)).status).toBe(404);
    expect((await call("POST", "/api/interviews/iv-00000000/retry")).status).toBe(404);
  });
});
