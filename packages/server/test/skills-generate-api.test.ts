import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryError, FactoryHome, type SkillGenerator } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const GLOBAL = { kind: "global" };
const DRAFT = { name: "commit-message", description: "Use when asked for a commit message.", body: "# Commit\n", problems: [], exists: false };
const MESSAGES = [{ role: "user", content: "commit messages" }];

let base: string;
let home: FactoryHome;
let calls: { scope: unknown; input: any; aborted: boolean }[];
let generate: SkillGenerator;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-skills-gen-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  const globalDir = path.join(base, "claude", "skills");
  await mkdir(globalDir, { recursive: true });
  calls = [];
  generate = async (scope, input, signal) => {
    calls.push({ scope, input, aborted: signal?.aborted ?? false });
    return { reply: "Drafted it.", draft: DRAFT };
  };
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], globalSkillsDir: globalDir, supervisorStatus: () => null, generateSkill: (...args) => generate(...args) });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function call(method: string, url: string, json?: unknown) {
  const res = await app.request(url, {
    method,
    headers: { host: HOST, authorization: `Bearer ${TOKEN}`, ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}

describe("POST /api/skills/generate", () => {
  it("returns the reply and the draft, and passes the conversation and the current draft on", async () => {
    const draft = { name: "x", description: "d", body: "b" };
    const res = await call("POST", "/api/skills/generate", { scope: GLOBAL, messages: MESSAGES, draft });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ reply: "Drafted it.", draft: DRAFT });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.scope).toEqual(GLOBAL);
    expect(calls[0]?.input).toEqual({ messages: MESSAGES, draft });
  });

  it("makes nothing: the draft is not in the factory until the normal create route is used", async () => {
    await call("POST", "/api/skills/generate", { scope: GLOBAL, messages: MESSAGES });
    const list = await call("GET", "/api/skills/global");
    expect(JSON.stringify(list.json)).not.toContain("commit-message");
  });

  it("rejects bodies it does not understand", async () => {
    const bad: unknown[] = [
      {},
      { scope: GLOBAL, messages: [] },
      { scope: GLOBAL, messages: MESSAGES, extra: 1 },
      { scope: GLOBAL, messages: [{ role: "system", content: "x" }] },
      { scope: GLOBAL, messages: [{ role: "user", content: "x", extra: 1 }] },
      { scope: GLOBAL, messages: Array.from({ length: 21 }, () => MESSAGES[0]) },
      { scope: GLOBAL, messages: [{ role: "user", content: "x".repeat(20_001) }] },
      { scope: GLOBAL, messages: MESSAGES, draft: { name: "x", description: "d", body: "b", more: true } },
      { scope: { kind: "project", project: "../x" }, messages: MESSAGES },
    ];
    for (const json of bad) expect((await call("POST", "/api/skills/generate", json)).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("refuses a project it does not know", async () => {
    const res = await call("POST", "/api/skills/generate", { scope: { kind: "project", project: "nope" }, messages: MESSAGES });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(calls).toHaveLength(0);
  });

  it("needs the token", async () => {
    const res = await app.request("/api/skills/generate", { method: "POST", headers: { host: HOST, "content-type": "application/json" }, body: JSON.stringify({ scope: GLOBAL, messages: MESSAGES }) });
    expect(res.status).toBe(401);
  });

  it("answers a second request with 409 while one is being drafted, and allows the next one after", async () => {
    let release!: () => void;
    generate = () => new Promise((resolve) => (release = () => resolve({ reply: "late", draft: null })));
    const first = call("POST", "/api/skills/generate", { scope: GLOBAL, messages: MESSAGES });
    await new Promise((r) => setTimeout(r, 20));
    const second = await call("POST", "/api/skills/generate", { scope: GLOBAL, messages: MESSAGES });
    expect(second.status).toBe(409);
    release();
    expect((await first).json).toEqual({ reply: "late", draft: null });
    generate = async () => ({ reply: "again", draft: null });
    expect((await call("POST", "/api/skills/generate", { scope: GLOBAL, messages: MESSAGES })).json.reply).toBe("again");
  });

  it("frees the slot when drafting fails, and maps the errors", async () => {
    generate = async () => {
      throw new FactoryError("skill-unavailable", "Claude Code is not installed");
    };
    const failed = await call("POST", "/api/skills/generate", { scope: GLOBAL, messages: MESSAGES });
    expect(failed.status).toBe(502);
    expect(failed.json).toEqual({ error: "Claude Code is not installed", code: "skill-unavailable" });
    generate = async () => {
      throw new FactoryError("skill-invalid", "The conversation is too long");
    };
    expect((await call("POST", "/api/skills/generate", { scope: GLOBAL, messages: MESSAGES })).status).toBe(400);
  });

  it("leaves the normal create route as it was", async () => {
    const res = await call("POST", "/api/skills", { scope: GLOBAL, name: "plain", description: "d", body: "b" });
    expect(res.status).toBe(201);
    expect((await call("POST", "/api/skills", { scope: GLOBAL, name: "plain", description: "d", body: "b" })).status).toBe(409);
  });
});
