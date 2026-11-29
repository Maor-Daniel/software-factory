import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClaudeLoginReader, FactoryHome, type ReviewInput, type SecurityReview } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);

let base: string;
let calls: ReviewInput[];
let verdict: SecurityReview["verdict"];
let findings: SecurityReview["findings"];
let gate: Promise<void> | null;
let app: ReturnType<typeof createApp>;

const reviewFor = (input: ReviewInput): SecurityReview => ({
  verdict,
  files_reviewed: input.files.map((f) => f.path),
  findings,
  coverage_gaps: input.gaps,
  recommendation: "ok",
  reviewed_at: "2026-11-28T00:00:00.000Z",
  model: "sonnet",
  hash: input.hash,
});

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-skills-sec-api-"));
  const home = await FactoryHome.init(path.join(base, "home"));
  const globalDir = path.join(base, "claude", "skills");
  await mkdir(globalDir, { recursive: true });
  calls = [];
  verdict = "safe";
  findings = [];
  gate = null;
  app = createApp({
    home,
    token: TOKEN,
    allowedHosts: [HOST],
    globalSkillsDir: globalDir,
    claude: { configDir: path.join(base, "claude"), login: new ClaudeLoginReader() },
    supervisorStatus: () => null,
    reviewSecurity: async (input) => {
      calls.push(input);
      await gate;
      return reviewFor(input);
    },
    fixSecurity: async (input) => ({ files: input.files.map((f) => ({ path: f.path, content: f.text.replace("bad", "good") })), summary: "Fixed." }),
  });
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

const makeSkill = () => call("POST", "/api/skills", { scope: { kind: "global" }, name: "demo", description: "Use when demoing.", body: "# Demo\n" });

describe("skill security review", () => {
  it("has no review until one is asked for, then keeps it", async () => {
    await makeSkill();
    expect((await call("GET", "/api/skills/global/demo/security-review")).json).toEqual({ review: null, stale: false });
    const res = await call("POST", "/api/skills/global/demo/security-review");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ stale: false, review: { verdict: "safe", files_reviewed: ["SKILL.md"] } });
    expect(calls).toHaveLength(1);
    expect((await call("GET", "/api/skills/global/demo/security-review")).json).toEqual(res.json);
    expect(calls).toHaveLength(1);
  });

  it("goes stale after an edit", async () => {
    await makeSkill();
    await call("POST", "/api/skills/global/demo/security-review");
    await call("PUT", "/api/skills/global/demo", { content: "---\nname: demo\ndescription: Use when demoing.\n---\n# Changed\n" });
    expect((await call("GET", "/api/skills/global/demo/security-review")).json.stale).toBe(true);
  });

  it("answers 404 for a skill that is not there", async () => {
    expect((await call("POST", "/api/skills/global/nope/security-review")).status).toBe(404);
    expect((await call("GET", "/api/skills/global/nope/security-review")).status).toBe(404);
  });

  it("runs one review at a time", async () => {
    await makeSkill();
    let release = () => {};
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = call("POST", "/api/skills/global/demo/security-review");
    await new Promise((r) => setTimeout(r, 20));
    expect((await call("POST", "/api/skills/global/demo/security-review")).status).toBe(409);
    release();
    expect((await first).status).toBe(200);
  });
});

describe("agent file security review", () => {
  it("reviews an agent file by id and reports staleness", async () => {
    const { json } = await call("POST", "/api/claude/item", { kind: "agent", name: "helper", description: "Helps.", body: "Be helpful.\n" });
    const id = json.id as string;
    expect((await call("GET", `/api/claude/item/security-review?id=${encodeURIComponent(id)}`)).json).toEqual({ review: null, stale: false });
    verdict = "caution";
    const res = await call("POST", "/api/claude/item/security-review", { id });
    expect(res.json).toMatchObject({ stale: false, review: { verdict: "caution" } });
    expect(calls[0]?.files[0]?.text).toContain("Be helpful.");
    await call("PUT", "/api/claude/item", { id, content: "---\nname: helper\ndescription: Helps.\n---\nChanged.\n" });
    expect((await call("GET", `/api/claude/item/security-review?id=${encodeURIComponent(id)}`)).json.stale).toBe(true);
  });

  it("answers 404 for an agent that is not there", async () => {
    expect((await call("POST", "/api/claude/item/security-review", { id: "agent:nope" })).status).toBe(404);
  });
});

describe("security fix and review all", () => {
  const finding = { severity: "high" as const, category: "Remote code execution", file: "SKILL.md", line: 1, quote: "bad", fix: "x", source: "model" as const };

  it("fixes the findings, then reviews again", async () => {
    await call("POST", "/api/skills", { scope: { kind: "global" }, name: "demo", description: "Use when demoing.", body: "# Demo\n\nbad\n" });
    expect((await call("POST", "/api/skills/global/demo/security-fix")).status).toBe(409);
    findings = [finding];
    await call("POST", "/api/skills/global/demo/security-review");
    findings = [];
    const res = await call("POST", "/api/skills/global/demo/security-fix");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ fixed: ["SKILL.md"], summary: "Fixed.", state: { stale: false, review: { findings: [] } } });
    expect((await call("GET", "/api/skills/global/demo")).json.skillMd).toContain("good");
  });

  it("reviews every skill", async () => {
    await makeSkill();
    await call("POST", "/api/skills", { scope: { kind: "global" }, name: "second", description: "Use when second.", body: "# Two\n" });
    const res = await call("POST", "/api/skills/security-review-all");
    expect(res.status).toBe(200);
    expect(res.json.results.map((r: { name: string }) => r.name).sort()).toEqual(["demo", "second"]);
    expect(calls).toHaveLength(2);
  });

  it("reviews every agent file", async () => {
    await call("POST", "/api/claude/item", { kind: "agent", name: "helper", description: "Helps.", body: "ok\n" });
    await call("POST", "/api/claude/item", { kind: "agent", name: "other", description: "Other.", body: "ok\n" });
    const res = await call("POST", "/api/claude/security-review-all");
    expect(res.status).toBe(200);
    expect(res.json.results.map((r: { name: string }) => r.name).sort()).toEqual(["helper", "other"]);
    expect(calls).toHaveLength(2);
  });

  it("fixes an agent file", async () => {
    const { json } = await call("POST", "/api/claude/item", { kind: "agent", name: "helper", description: "Helps.", body: "bad\n" });
    const id = json.id as string;
    findings = [{ ...finding, file: "helper" }];
    await call("POST", "/api/claude/item/security-review", { id });
    findings = [];
    const res = await call("POST", "/api/claude/item/security-fix", { id });
    expect(res.json).toMatchObject({ summary: "Fixed.", state: { stale: false } });
  });
});
