import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryChatService, ClaudeLoginReader, DEFAULT_DREAMER_PROMPT, DreamerService, FactoryError, FactoryHome, type DreamPipeline } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";
import { answer, fakeClaude, type FakeClaude } from "../../core/test/fake-claude";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });
const ASK = { type: "single", question: "Who would use it?", options: ["My team", "Customers"], allowOther: true };
const reply = `Nice.\n\n\`\`\`dream\n${JSON.stringify({ topic: "users", coverage: { problem: "covered" }, brief: { title: "Invoice triage", problem: "By hand" } })}\n\`\`\`\n\n\`\`\`ask\n${JSON.stringify(ASK)}\n\`\`\``;

let base: string;
let home: FactoryHome;
let fake: FakeClaude;
let app: ReturnType<typeof createApp>;
let signedIn = SIGNED_IN;
let chatService: FactoryChatService;
const created: { project: string; title: string; idea: string }[] = [];
const started: string[] = [];
let localOnly = false;

const pipeline = {
  async create(input: { project: string; title: string; idea: string }) {
    if (localOnly) throw new FactoryError("pipeline-invalid", "Projects in local-only mode have no PR stages");
    created.push(input);
    return { item: { id: "w-0000abcd" } };
  },
  async start(id: string) {
    started.push(id);
    return {};
  },
} as unknown as DreamPipeline;

beforeEach(async () => {
  signedIn = SIGNED_IN;
  localOnly = false;
  created.length = 0;
  started.length = 0;
  base = await mkdtemp(path.join(tmpdir(), "sf-dream-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  fake = await fakeClaude(base);
  const login = new ClaudeLoginReader({ env: {}, cacheMs: 0, exec: async () => ({ code: 0, stdout: signedIn, stderr: "" }) });
  const chat = new FactoryChatService({ home, login, bin: fake.bin, env: fake.env });
  chatService = chat;
  const dreamer = new DreamerService({ home, chat, pipeline });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], claude: { configDir: path.join(base, "claude"), login }, chat, dreamer, supervisorStatus: () => null });
});
afterEach(async () => {
  // Turns belong to the server and go on without a page: end them, and wait, before the folder they write to is removed.
  chatService.stopAll();
  for (let i = 0; i < 200 && chatService.running().length > 0; i++) await new Promise((r) => setTimeout(r, 10));
  // A turn's last write can land while the folder is being removed: retry instead of failing on a half-empty folder.
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const headers = (extra: Record<string, string> = {}) => ({ host: HOST, authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...extra });
const call = (method: string, url: string, body?: unknown) => app.request(url, { method, headers: headers(), body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (res: Response): Promise<any> => res.json();

async function events(res: Response): Promise<{ event: string; data: any }[]> {
  return (await res.text())
    .split("\n\n")
    .filter((b) => b.trim() !== "")
    .map((block) => ({ event: /^event: (.*)$/m.exec(block)?.[1] ?? "message", data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null") }));
}

async function newDream() {
  const res = await call("POST", "/api/dreams", {});
  expect(res.status).toBe(201);
  return (await json(res)) as { dream: { id: string; conversation: string }; messages: { ask?: unknown }[]; draft: { title: string; idea: string } };
}

describe("dreamer", () => {
  it("needs the token", async () => {
    for (const url of ["/api/dreams", "/api/dreams/worker/prompt"]) expect((await app.request(url, { headers: { host: HOST } })).status).toBe(401);
    expect((await app.request("/api/dreams", { method: "POST", headers: { host: HOST }, body: "{}" })).status).toBe(401);
  });

  it("opens a new dream with a question and no model call", async () => {
    const view = await newDream();
    expect(view.messages).toHaveLength(1);
    expect(view.messages[0]?.ask).toMatchObject({ type: "single", allowOther: true });
    expect(await fake.calls()).toEqual([]);
    expect((await json(await call("GET", "/api/dreams"))).dreams).toHaveLength(1);
    expect((await call("POST", "/api/dreams", { extra: 1 })).status).toBe(400);
  });

  it("streams a turn that ends with ask and dream, and keeps it out of the chat list", async () => {
    const { dream } = await newDream();
    await fake.say(answer(reply, "s1"));
    const res = await call("POST", `/api/dreams/${dream.id}/turn`, { prompt: "Finance sorts invoices by hand" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const got = await events(res);
    expect(got.map((e) => e.event)).toEqual(["session", "text", "text", "done", "ask", "dream"]);
    expect(got.find((e) => e.event === "ask")?.data.ask).toMatchObject({ type: "single" });
    expect(got.at(-1)?.data.dream).toMatchObject({ title: "Invoice triage", coverage: { problem: "covered" } });

    const one = await json(await call("GET", `/api/dreams/${dream.id}`));
    expect(one.messages.map((m: { role: string }) => m.role)).toEqual(["assistant", "user", "assistant"]);
    expect(one.messages[1].text).toBe("Finance sorts invoices by hand");
    expect(one.messages[2]).toMatchObject({ text: "Nice.", ask: { type: "single" } });
    expect((await json(await call("GET", "/api/chat/conversations"))).conversations).toEqual([]);
  });

  it("refuses bad turns with a status before any stream starts", async () => {
    const { dream } = await newDream();
    expect((await call("POST", `/api/dreams/${dream.id}/turn`, { prompt: "  " })).status).toBe(400);
    expect((await call("POST", `/api/dreams/${dream.id}/turn`, { bogus: true })).status).toBe(400);
    expect((await call("POST", `/api/dreams/${dream.id}/turn`, { prompt: "x".repeat(50_001) })).status).toBe(400);
    expect((await call("POST", "/api/dreams/00000000-0000-0000-0000-000000000000/turn", { prompt: "hi" })).status).toBe(404);
    expect((await call("GET", "/api/dreams/nope")).status).toBe(404);
    signedIn = JSON.stringify({ loggedIn: false });
    const res = await call("POST", `/api/dreams/${dream.id}/turn`, { prompt: "hi" });
    expect(res.status).toBe(503);
    expect((await json(res)).code).toBe("chat-unavailable");
  });

  it("answers 409 to a second turn while one is running", async () => {
    const { dream } = await newDream();
    await fake.say(answer("one", "s"));
    const first = await call("POST", `/api/dreams/${dream.id}/turn`, { prompt: "first" });
    const second = await call("POST", `/api/dreams/${dream.id}/turn`, { prompt: "second" });
    expect(second.status).toBe(409);
    expect((await json(second)).code).toBe("chat-busy");
    await events(first);
    expect((await call("POST", `/api/dreams/${dream.id}/turn`, { prompt: "third" })).status).toBe(200);
  });

  it("keeps a turn going when the page leaves, lets a returning page watch it, and ends it only on Stop", async () => {
    const { dream } = await newDream();
    await writeFile(path.join(fake.dir, "slow"), "");
    const res = await call("POST", `/api/dreams/${dream.id}/turn`, { prompt: "first" });
    const reader = res.body!.getReader();
    let seen = "";
    while (!seen.includes("event: text")) seen += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 200));
    expect(chatService.working(dream.conversation)).not.toBeNull();
    expect((await json(await call("GET", `/api/dreams/${dream.id}`))).working).not.toBeNull();
    expect((await json(await call("GET", "/api/dreams"))).working).toHaveProperty(dream.id);
    // Nothing else may touch it meanwhile.
    expect((await call("DELETE", `/api/dreams/${dream.id}`)).status).toBe(409);
    const back = await call("GET", `/api/dreams/${dream.id}/events`);
    expect(back.status).toBe(200);
    expect(new TextDecoder().decode((await back.body!.getReader().read()).value)).toContain("event: session");
    expect(await json(await call("POST", `/api/dreams/${dream.id}/stop`))).toEqual({ stopped: true });
    for (let i = 0; i < 200 && (await json(await call("GET", `/api/dreams/${dream.id}`))).working !== null; i++) await new Promise((r) => setTimeout(r, 20));
    expect((await call("GET", `/api/dreams/${dream.id}/events`)).status).toBe(204);
  });

  it("edits the brief, and refuses a brief of the wrong shape", async () => {
    const { dream } = await newDream();
    const brief = { title: "Mine", summary: "s", problem: "", users: "", outcome: "", data: "", where: "", scale: "", constraints: "", open_questions: [] };
    const saved = await json(await call("PUT", `/api/dreams/${dream.id}/brief`, brief));
    expect(saved.dream).toMatchObject({ title: "Mine", brief: { summary: "s" } });
    expect((await call("PUT", `/api/dreams/${dream.id}/brief`, { title: 3 })).status).toBe(400);
  });

  it("edits and resets the worker prompt, warning when the blocks are gone", async () => {
    expect(await json(await call("GET", "/api/dreams/worker/prompt"))).toMatchObject({ content: DEFAULT_DREAMER_PROMPT, is_default: true, check: { ok: true } });
    const saved = await json(await call("PUT", "/api/dreams/worker/prompt", { content: "Dream." }));
    expect(saved).toMatchObject({ content: "Dream.", is_default: false, check: { ok: false } });
    expect((await call("PUT", "/api/dreams/worker/prompt", { content: "" })).status).toBe(400);
    expect((await call("PUT", "/api/dreams/worker/prompt", { content: "ANTHROPIC_API_KEY=sk-ant-abcdefghijklmnop1234" })).status).toBe(409);
    expect((await json(await call("POST", "/api/dreams/worker/prompt/check", { content: "Dream." }))).ok).toBe(false);
    expect((await json(await call("POST", "/api/dreams/worker/prompt/reset"))).is_default).toBe(true);
  });

  it("promotes to a work item once, and answers 200 with the same item the second time", async () => {
    const { dream } = await newDream();
    const body = { project: "acme", title: "Invoice triage", idea: "Sort invoices", skills: ["tdd"], start: true };
    const res = await call("POST", `/api/dreams/${dream.id}/promote`, body);
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ item: "w-0000abcd", project: "acme", created: true, start_error: null });
    expect(created).toEqual([{ project: "acme", title: "Invoice triage", idea: "Sort invoices", skills: ["tdd"] }]);
    expect(started).toEqual(["w-0000abcd"]);
    const again = await call("POST", `/api/dreams/${dream.id}/promote`, body);
    expect(again.status).toBe(200);
    expect(await json(again)).toMatchObject({ item: "w-0000abcd", created: false });
    expect(created).toHaveLength(1);
    expect((await json(await call("GET", `/api/dreams/${dream.id}`))).dream.promoted).toMatchObject({ item: "w-0000abcd" });
  });

  it("refuses a bad promotion and passes on the pipeline's refusal", async () => {
    const { dream } = await newDream();
    expect((await call("POST", `/api/dreams/${dream.id}/promote`, { project: "acme" })).status).toBe(400);
    expect((await call("POST", `/api/dreams/${dream.id}/promote`, { project: "acme", title: "t", idea: "i", extra: 1 })).status).toBe(400);
    localOnly = true;
    const res = await call("POST", `/api/dreams/${dream.id}/promote`, { project: "acme", title: "t", idea: "i" });
    expect(res.status).toBe(409);
    expect((await json(await call("GET", `/api/dreams/${dream.id}`))).dream.promoted).toBeNull();
  });

  it("deletes a dream", async () => {
    const { dream } = await newDream();
    expect((await call("DELETE", `/api/dreams/${dream.id}`)).status).toBe(200);
    expect((await call("GET", `/api/dreams/${dream.id}`)).status).toBe(404);
  });
});
