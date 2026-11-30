import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FactoryChatService,
  type ChatEvent,
  type ChatRun,
  ClaudeLoginReader,
  FactoryHome,
  KEEP_API_ENV,
  READ_ONLY_TOOLS,
  buildChatArgs,
  getConversation,
  deleteConversation,
  listConversations,
  readMessages,
  setLocalPath,
  writeInstructions,
} from "../src";
import { answer, fakeClaude } from "./fake-claude";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });
const loginWith = (stdout: string) => new ClaudeLoginReader({ env: {}, cacheMs: 0, exec: async () => ({ code: 0, stdout, stderr: "" }) });

async function setup(opts: { login?: string; env?: NodeJS.ProcessEnv } = {}) {
  const base = await tempDir("sf-chat-");
  const home = await FactoryHome.init(path.join(base, "home"));
  const fake = await fakeClaude(base);
  const service = new FactoryChatService({
    home,
    login: loginWith(opts.login ?? SIGNED_IN),
    bin: fake.bin,
    env: { ...fake.env, ANTHROPIC_API_KEY: "sk-not-real", ...opts.env },
  });
  return { base, home, fake, service };
}

async function drain(run: ChatRun): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const e of run.events) out.push(e);
  return out;
}

describe("buildChatArgs", () => {
  const base = { prompt: "hi", resume: null, tools: "read-only" as const, instructions: "" };

  it("streams, appends instructions, and puts the prompt after -- so a dash cannot be read as a flag", () => {
    const args = buildChatArgs({ ...base, prompt: "--help me", instructions: "Be brief." });
    expect(args.slice(0, 5)).toEqual(["-p", "--output-format", "stream-json", "--include-partial-messages", "--verbose"]);
    expect(args).toContain("--append-system-prompt");
    expect(args).not.toContain("--system-prompt");
    expect(args.slice(-2)).toEqual(["--", "--help me"]);
  });

  it("resumes a session, and says nothing about instructions when there are none", () => {
    const args = buildChatArgs({ ...base, resume: "abc" });
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--resume") + 1]).toBe("abc");
    expect(args).not.toContain("--append-system-prompt");
  });

  it("allows only reading and searching by default, never skipping permissions or --bare", () => {
    const args = buildChatArgs(base);
    expect(args[args.indexOf("--tools") + 1]).toBe(READ_ONLY_TOOLS.join(","));
    expect(args).toContain("--allowedTools");
    expect(args.join(" ")).not.toMatch(/dangerously|--bare|Bash|Edit|Write/);
  });

  it("can allow no tools at all", () => {
    const args = buildChatArgs({ ...base, tools: "none" });
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).not.toContain("--allowedTools");
  });
});

describe("FactoryChatService", () => {
  it("answers a first message, keeps it, and runs with no API key in its environment", async () => {
    const { fake, service, home } = await setup();
    const run = await service.send({ prompt: "What is a monad?" });
    const events = await drain(run);
    expect(events.map((e) => e.type)).toEqual(["session", "text", "text", "done"]);
    expect(events[0]).toMatchObject({ type: "session", conversation: run.conversation.id });
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toBe("Hello there");

    const [call] = await fake.calls();
    expect(call?.apiKey).toBe("unset");
    expect(call?.cwd.endsWith(path.join(".local", "chat-cwd"))).toBe(true);
    expect(call?.cwd).not.toBe(home.root);
    expect(call?.args.at(-1)).toBe("What is a monad?");

    const meta = await getConversation(home, run.conversation.id);
    expect(meta).toMatchObject({ title: "What is a monad?", session_id: "sess-1", turns: 1, project: null, tools: "read-only" });
    expect(meta.cost_usd).toBeCloseTo(0.01);
    expect((await readMessages(home, meta.id)).map((m) => [m.role, m.text])).toEqual([
      ["user", "What is a monad?"],
      ["assistant", "Hello there"],
    ]);
  });

  it("resumes the session on a follow up, and keeps the conversation's tools", async () => {
    const { fake, service, home } = await setup();
    const first = await service.send({ prompt: "one", tools: "none" });
    await drain(first);
    await fake.say(answer("Second", "sess-2", 0.02), 2);
    const second = await service.send({ conversation: first.conversation.id, prompt: "two", tools: "read-only" });
    await drain(second);

    const calls = await fake.calls();
    expect(calls[1]?.args).toContain("--resume");
    expect(calls[1]?.args[calls[1]!.args.indexOf("--resume") + 1]).toBe("sess-1");
    expect(calls[1]?.args[calls[1]!.args.indexOf("--tools") + 1]).toBe("");
    const meta = await getConversation(home, first.conversation.id);
    expect(meta).toMatchObject({ turns: 2, session_id: "sess-2", title: "one" });
    expect(meta.cost_usd).toBeCloseTo(0.03);
    expect((await readMessages(home, meta.id)).map((m) => m.text)).toEqual(["one", "Hello there", "two", "Second"]);
  });

  it("does not bring a conversation back when it is deleted while answering", async () => {
    const { service, home } = await setup();
    const run = await service.send({ prompt: "going away" });
    await deleteConversation(home, run.conversation.id);
    await drain(run);
    expect((await listConversations(home)).map((c) => c.id)).not.toContain(run.conversation.id);
  });

  it("appends the chat instructions file", async () => {
    const { fake, service, home } = await setup();
    await writeInstructions(home, "Answer like a careful engineer.");
    await drain(await service.send({ prompt: "hi" }));
    const args = (await fake.calls())[0]!.args;
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe("Answer like a careful engineer.");
  });

  it("runs in a project's checkout", async () => {
    const { base, fake, service, home } = await setup();
    const checkout = path.join(base, "checkout");
    await mkdir(checkout);
    await setLocalPath(home, "demo", checkout);
    const run = await service.send({ prompt: "look around", project: "demo" });
    await drain(run);
    expect((await fake.calls())[0]?.cwd).toBe(await import("node:fs/promises").then((fs) => fs.realpath(checkout)));
    expect(run.conversation.project).toBe("demo");
  });

  it("refuses a project that has no checkout here, before any process starts", async () => {
    const { fake, service } = await setup();
    await expect(service.send({ prompt: "x", project: "ghost" })).rejects.toMatchObject({ code: "chat-invalid" });
    expect(await fake.calls()).toEqual([]);
  });

  it("refuses an empty or huge message", async () => {
    const { service } = await setup();
    await expect(service.send({ prompt: "   " })).rejects.toMatchObject({ code: "chat-invalid" });
    await expect(service.send({ prompt: "x".repeat(50_001) })).rejects.toMatchObject({ code: "chat-invalid" });
  });

  it("refuses when Claude Code is not signed in to the subscription, and says why", async () => {
    const { fake, service } = await setup({ login: JSON.stringify({ loggedIn: false }) });
    await expect(service.send({ prompt: "hi" })).rejects.toMatchObject({ code: "chat-unavailable", message: expect.stringContaining("not signed in") });
    expect(await fake.calls()).toEqual([]);
  });

  it("refuses when signed in with something other than the subscription, unless the opt-out is set", async () => {
    const api = JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" });
    const refused = await setup({ login: api });
    await expect(refused.service.send({ prompt: "hi" })).rejects.toMatchObject({ code: "chat-unavailable" });
    const allowed = await setup({ login: api, env: { [KEEP_API_ENV]: "1" } });
    await drain(await allowed.service.send({ prompt: "hi" }));
    expect((await allowed.fake.calls())[0]?.apiKey).toBe("sk-not-real");
  });

  it("says Claude Code is missing when it is", async () => {
    const { base, home } = await setup();
    const service = new FactoryChatService({ home, login: loginWith(SIGNED_IN), bin: path.join(base, "nope"), env: { PATH: process.env.PATH } });
    const events = await drain(await service.send({ prompt: "hi" }));
    expect(events.at(-1)).toMatchObject({ type: "error", code: "chat-failed", message: expect.stringContaining("not installed") });
  });

  it("reports a crash, keeps the question, and keeps the conversation usable", async () => {
    const { fake, service, home } = await setup();
    await fake.say([{ type: "system", subtype: "init", session_id: "s" }]);
    await import("node:fs/promises").then((fs) => fs.writeFile(path.join(fake.dir, "exit"), "2"));
    await import("node:fs/promises").then((fs) => fs.writeFile(path.join(fake.dir, "stderr"), "boom happened\n"));
    const run = await service.send({ prompt: "will fail" });
    const events = await drain(run);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "chat-failed", message: expect.stringContaining("boom happened") });
    expect((await readMessages(home, run.conversation.id)).map((m) => m.role)).toEqual(["user"]);
    // The conversation is free again.
    await fake.say(answer("fine", "s"));
    await import("node:fs/promises").then((fs) => Promise.all([fs.rm(path.join(fake.dir, "exit")), fs.rm(path.join(fake.dir, "stderr"))]));
    expect((await drain(await service.send({ conversation: run.conversation.id, prompt: "again" }))).at(-1)?.type).toBe("done");
  });

  it("passes on an error result once, not twice", async () => {
    const { fake, service } = await setup();
    await fake.say([
      { type: "system", subtype: "init", session_id: "s" },
      { type: "result", subtype: "error", is_error: true, result: "Usage limit reached" },
    ]);
    await import("node:fs/promises").then((fs) => fs.writeFile(path.join(fake.dir, "exit"), "1"));
    const events = await drain(await service.send({ prompt: "hi" }));
    expect(events.filter((e) => e.type === "error")).toEqual([{ type: "error", code: "chat-failed", message: "Usage limit reached" }]);
  });

  it("carries on from the saved transcript when Claude Code has lost the session (an error line)", async () => {
    const { home, fake, service } = await setup();
    const first = await service.send({ prompt: "one" });
    await drain(first);
    await fake.say([{ type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found with session ID: sess-1"] }], 2);
    await fake.say(answer("Fresh answer", "sess-2"), 3);
    const events = await drain(await service.send({ conversation: first.conversation.id, prompt: "two" }));
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(events).toContainEqual({ type: "status", status: "continuing from the saved transcript" });
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    const calls = await fake.calls();
    expect(calls).toHaveLength(3);
    const reseeded = calls[2]?.args ?? [];
    expect(reseeded).not.toContain("--resume");
    expect(reseeded.at(-1)).toContain("saved transcript");
    expect(reseeded.at(-1)).toContain("Person: one");
    expect(reseeded.at(-1)).toContain("two");
    expect((await getConversation(home, first.conversation.id)).session_id).toBe("sess-2");
  });

  it("stores the new session after a reseed, and says so plainly when even the fresh turn fails", async () => {
    const { home, fake, service } = await setup();
    const first = await service.send({ prompt: "one" });
    await drain(first);
    await fake.say([]);
    await import("node:fs/promises").then((fs) => Promise.all([fs.writeFile(path.join(fake.dir, "exit"), "1"), fs.writeFile(path.join(fake.dir, "stderr"), "No conversation found with session ID: sess-1\n")]));
    const events = await drain(await service.send({ conversation: first.conversation.id, prompt: "two" }));
    expect(events.at(-1)).toMatchObject({ type: "error", code: "chat-failed" });
    expect((await fake.calls()).length).toBe(3);
    expect((await getConversation(home, first.conversation.id)).session_id).toBeNull();
  });

  it("refuses a second message while one is being answered, and a fourth at once", async () => {
    const { fake, service } = await setup();
    await import("node:fs/promises").then((fs) => fs.writeFile(path.join(fake.dir, "slow"), ""));
    const a = await service.send({ prompt: "a" });
    const reading = drain(a);
    await expect(service.send({ conversation: a.conversation.id, prompt: "again" })).rejects.toMatchObject({ code: "chat-busy" });
    const b = await service.send({ prompt: "b" });
    const c = await service.send({ prompt: "c" });
    await expect(service.send({ prompt: "d" })).rejects.toMatchObject({ code: "chat-busy" });
    for (const run of [a, b, c]) run.abort();
    await reading;
    await Promise.all([drain(b), drain(c)]);
    // Room again.
    await import("node:fs/promises").then((fs) => fs.rm(path.join(fake.dir, "slow")));
    expect((await drain(await service.send({ prompt: "e" }))).at(-1)?.type).toBe("done");
  });

  it("ends the process when stopped, and keeps what had been said", async () => {
    const { fake, service, home } = await setup();
    await import("node:fs/promises").then((fs) => fs.writeFile(path.join(fake.dir, "slow"), ""));
    const run = await service.send({ prompt: "long one" });
    const seen: ChatEvent[] = [];
    for await (const e of run.events) {
      seen.push(e);
      if (e.type === "text") run.abort();
    }
    const pid = Number((await readFile(path.join(fake.dir, "pid"), "utf8")).trim());
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(seen.some((e) => e.type === "error")).toBe(false);
    const meta = await getConversation(home, run.conversation.id);
    expect(meta.turns).toBe(1);
    expect((await readMessages(home, meta.id)).at(-1)).toMatchObject({ role: "assistant" });
  });

  it("lists conversations newest first", async () => {
    const { service, home } = await setup();
    const a = await service.send({ prompt: "first" });
    await drain(a);
    await new Promise((r) => setTimeout(r, 5));
    const b = await service.send({ prompt: "second" });
    await drain(b);
    expect((await listConversations(home)).map((m) => m.title)).toEqual(["second", "first"]);
  });
});
