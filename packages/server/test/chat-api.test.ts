import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryChatService, ClaudeLoginReader, FactoryHome } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";
import { answer, fakeClaude, type FakeClaude } from "../../core/test/fake-claude";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });

let base: string;
let fake: FakeClaude;
let app: ReturnType<typeof createApp>;
let signedIn = SIGNED_IN;
let chatService: FactoryChatService;

beforeEach(async () => {
  signedIn = SIGNED_IN;
  base = await mkdtemp(path.join(tmpdir(), "sf-chat-api-"));
  const home = await FactoryHome.init(path.join(base, "home"));
  fake = await fakeClaude(base);
  const login = new ClaudeLoginReader({ env: {}, cacheMs: 0, exec: async () => ({ code: 0, stdout: signedIn, stderr: "" }) });
  const skills = { home, globalDir: path.join(base, "claude", "skills") };
  const chat = new FactoryChatService({ home, login, bin: fake.bin, env: fake.env, skills });
  chatService = chat;
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], claude: { configDir: path.join(base, "claude"), login }, globalSkillsDir: skills.globalDir, chat, supervisorStatus: () => null });
});
afterEach(async () => {
  // Turns belong to the server and go on without a page: end them, and wait, before the folder they write to is removed.
  chatService.stopAll();
  for (let i = 0; i < 200 && chatService.running().length > 0; i++) await new Promise((r) => setTimeout(r, 10));
  // A turn's last write can land while the folder is being removed: retry instead of failing on a half-empty folder.
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const headers = (extra: Record<string, string> = {}) => ({ host: HOST, authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...extra });
const call = (method: string, url: string, body?: unknown) => app.request(url, { method, headers: headers(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const post = (body: unknown, init: RequestInit = {}) => app.request("/api/chat", { method: "POST", headers: headers(), body: typeof body === "string" ? body : JSON.stringify(body), ...init });

/** The events of a finished SSE response, in order. */
async function events(res: Response): Promise<{ event: string; data: any }[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .filter((b) => b.trim() !== "")
    .map((block) => {
      const ev = /^event: (.*)$/m.exec(block)?.[1] ?? "message";
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? "null";
      return { event: ev, data: JSON.parse(data) };
    });
}

describe("POST /api/chat", () => {
  it("streams the answer as server-sent events", async () => {
    const res = await post({ prompt: "hello" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-cache");
    const got = await events(res);
    expect(got.map((e) => e.event)).toEqual(["session", "text", "text", "done"]);
    expect(got.filter((e) => e.event === "text").map((e) => e.data.text).join("")).toBe("Hello there");
    expect(got[0]?.data.conversation).toMatch(/^[0-9a-f-]{36}$/);
    expect(got.at(-1)?.data).toMatchObject({ type: "done", output_tokens: 5 });
  });

  it("keeps the conversation, and a follow up resumes it", async () => {
    const first = await events(await post({ prompt: "one" }));
    const id = first[0]?.data.conversation as string;
    await fake.say(answer("Again", "sess-2"), 2);
    await events(await post({ conversation: id, prompt: "two" }));

    const list: any = await (await app.request("/api/chat/conversations", { headers: headers() })).json();
    expect(list.conversations).toHaveLength(1);
    expect(list.conversations[0]).toMatchObject({ id, title: "one", turns: 2 });
    const one: any = await (await app.request(`/api/chat/conversations/${id}`, { headers: headers() })).json();
    expect(one.messages.map((m: { text: string }) => m.text)).toEqual(["one", "Hello there", "two", "Again"]);
    expect((await fake.calls())[1]?.args).toContain("--resume");

    expect((await app.request(`/api/chat/conversations/${id}`, { method: "DELETE", headers: headers() })).status).toBe(200);
    expect((await app.request(`/api/chat/conversations/${id}`, { headers: headers() })).status).toBe(404);
  });

  it("needs the token and a known Host", async () => {
    const noToken = await app.request("/api/chat", { method: "POST", headers: { host: HOST, "content-type": "application/json" }, body: JSON.stringify({ prompt: "x" }) });
    expect(noToken.status).toBe(401);
    const otherHost = await app.request("/api/chat", { method: "POST", headers: headers({ host: "evil.example:4400" }), body: JSON.stringify({ prompt: "x" }) });
    expect(otherHost.status).toBe(403);
    const otherOrigin = await app.request("/api/chat", { method: "POST", headers: headers({ origin: "http://evil.example" }), body: JSON.stringify({ prompt: "x" }) });
    expect(otherOrigin.status).toBe(403);
    expect(await fake.calls()).toEqual([]);
  });

  it("refuses a body that is not exactly what it takes, before starting anything", async () => {
    for (const bad of [{}, { prompt: "" }, { prompt: "x", extra: 1 }, { prompt: "x", tools: "everything" }, { prompt: 5 }, { prompt: "x".repeat(50_001) }, "not json"]) {
      expect((await post(bad)).status).toBe(400);
    }
    expect(await fake.calls()).toEqual([]);
  });

  it("answers 404 for a conversation that does not exist", async () => {
    expect((await post({ conversation: "11111111-1111-1111-1111-111111111111", prompt: "x" })).status).toBe(404);
    expect((await post({ conversation: "../../etc", prompt: "x" })).status).toBe(404);
  });

  it("answers 503 with the reason when Claude Code is not signed in", async () => {
    signedIn = JSON.stringify({ loggedIn: false });
    const res = await post({ prompt: "x" });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "chat-unavailable", error: expect.stringContaining("not signed in") });
  });

  it("answers 409 while the conversation is still answering", async () => {
    await writeFile(path.join(fake.dir, "slow"), "");
    const controller = new AbortController();
    const first = await post({ prompt: "slow one" }, { signal: controller.signal });
    const reader = first.body!.getReader();
    const firstChunk = await reader.read();
    const id = /"conversation":"([0-9a-f-]{36})"/.exec(new TextDecoder().decode(firstChunk.value))?.[1];
    expect(id).toBeDefined();
    const second = await post({ conversation: id, prompt: "again" });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: "chat-busy" });
    await reader.cancel();
    controller.abort();
  });

  it("keeps the process going when the page goes away mid answer, and ends it on Stop", async () => {
    await writeFile(path.join(fake.dir, "slow"), "");
    const res = await post({ prompt: "long" });
    const reader = res.body!.getReader();
    // Wait until the text started, so the process is surely running.
    let seen = "";
    while (!seen.includes("event: text")) seen += new TextDecoder().decode((await reader.read()).value);
    const id = /"conversation":"([0-9a-f-]{36})"/.exec(seen)?.[1] as string;
    const pid = Number((await readFile(path.join(fake.dir, "pid"), "utf8")).trim());
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 300));
    expect(alive()).toBe(true);

    // It shows as working, and a page that comes back is given the turn from its start.
    const list = (await (await call("GET", "/api/chat/conversations")).json()) as { conversations: { id: string }[] };
    expect(list.conversations[0]).toMatchObject({ id, working: { activity: null } });
    expect(await (await call("GET", "/api/working")).json()).toMatchObject({ working: [{ conversation: id, kind: "chat" }] });
    const again = await call("GET", `/api/chat/conversations/${id}/events`);
    expect(again.status).toBe(200);
    const text = await again.body!.getReader().read();
    expect(new TextDecoder().decode(text.value)).toContain("event: session");

    // A conversation that is working cannot be deleted.
    expect((await call("DELETE", `/api/chat/conversations/${id}`)).status).toBe(409);

    expect(await (await call("POST", `/api/chat/conversations/${id}/stop`)).json()).toEqual({ stopped: true });
    const deadline = Date.now() + 5000;
    while (alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(alive()).toBe(false);
    for (let i = 0; i < 100 && chatService.working(id) !== null; i++) await new Promise((r) => setTimeout(r, 20));
    const idle = await call("GET", `/api/chat/conversations/${id}/events`);
    expect(idle.status).toBe(204);
    expect(await (await call("GET", "/api/working")).json()).toEqual({ working: [] });
  });

  it("stops everything at once", async () => {
    await writeFile(path.join(fake.dir, "slow"), "");
    await post({ prompt: "one" });
    await post({ prompt: "two" });
    expect(await (await call("POST", "/api/working/stop-all")).json()).toEqual({ stopped: 2 });
  });
});

describe("chat skills", () => {
  async function addSkill(name: string) {
    const dir = path.join(base, "claude", "skills", name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Does ${name}\n---\nBody\n`);
  }

  it("lists the installed skills for the picker", async () => {
    await addSkill("review");
    const res = await app.request("/api/chat/skills", { headers: headers() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ skills: [{ name: "review", description: "Does review", scope: "global" }] });
  });

  it("runs a message with a skill as /name text", async () => {
    await addSkill("review");
    await events(await post({ prompt: "check this", skill: "review" }));
    expect((await fake.calls())[0]?.args.at(-1)).toBe("/review check this");
  });

  it("answers 400 for a skill that is not there, before starting anything", async () => {
    const res = await post({ prompt: "x", skill: "ghost" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "chat-invalid" });
    expect(await fake.calls()).toEqual([]);
  });
});

describe("chat instructions", () => {
  it("are read, saved, and refused when they hold a secret", async () => {
    const get = async () => ((await (await app.request("/api/chat/instructions", { headers: headers() })).json()) as { content: string }).content;
    expect(await get()).toBe("");
    const ok = await app.request("/api/chat/instructions", { method: "PUT", headers: headers(), body: JSON.stringify({ content: "Be brief.\n" }) });
    expect(ok.status).toBe(200);
    expect(await get()).toBe("Be brief.\n");
    const blocked = await app.request("/api/chat/instructions", { method: "PUT", headers: headers(), body: JSON.stringify({ content: `token ghp_${"A".repeat(36)}` }) });
    expect(blocked.status).toBe(409);
    expect(await get()).toBe("Be brief.\n");
    expect((await app.request("/api/chat/instructions", { method: "PUT", headers: headers(), body: JSON.stringify({ content: "x", more: 1 }) })).status).toBe(400);
  });
});
