import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type ChatEvent, FactoryChatService, ClaudeLoginReader, FactoryHome, PidRegistry, buildSeed, looksLikeOurClaude, setLocalPath, sweepOrphans } from "../src";
import { answer, fakeClaude } from "./fake-claude";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });
const login = new ClaudeLoginReader({ env: {}, cacheMs: 0, exec: async () => ({ code: 0, stdout: SIGNED_IN, stderr: "" }) });

async function setup(extra: Partial<ConstructorParameters<typeof FactoryChatService>[0]> = {}) {
  const base = await tempDir("sf-chat-bg-");
  const home = await FactoryHome.init(path.join(base, "home"));
  const fake = await fakeClaude(base);
  const service = new FactoryChatService({ home, login, bin: fake.bin, env: fake.env, ...extra });
  const slow = (on: boolean) => (on ? writeFile(path.join(fake.dir, "slow"), "") : rm(path.join(fake.dir, "slow"), { force: true }));
  return { base, home, fake, service, slow };
}

async function read(events: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

describe("chat in the background", () => {
  it("goes on when the only viewer leaves, until it is stopped", async () => {
    const { service, slow } = await setup();
    await slow(true);
    const run = await service.start({ prompt: "hello" });
    run.close();
    expect(service.working(run.conversation.id)).not.toBeNull();
    expect(service.workingNow()).toHaveProperty(run.conversation.id);
    expect(service.running()).toMatchObject([{ conversation: run.conversation.id, kind: "chat" }]);
    // Leaving did not end it: it can still be watched, from the start, and ended by Stop.
    const late = service.watch(run.conversation.id);
    expect(late).not.toBeNull();
    expect(service.stop(run.conversation.id)).toBe(true);
    if (late) expect((await read(late))[0]).toMatchObject({ type: "session" });
    for (let i = 0; i < 400 && service.working(run.conversation.id) !== null; i++) await new Promise((r) => setTimeout(r, 5));
    expect(service.working(run.conversation.id)).toBeNull();
  });

  it("replays what happened to a viewer that joins late, and ends it when the turn ends", async () => {
    const { service } = await setup();
    const run = await service.start({ prompt: "hello" });
    const late = service.watch(run.conversation.id);
    const seen = late ? await read(late) : [];
    const first = await read(run.events);
    expect(first.at(-1)).toMatchObject({ type: "done" });
    if (late) expect(seen.at(-1)).toMatchObject({ type: "done" });
    expect(service.working(run.conversation.id)).toBeNull();
    expect(service.watch(run.conversation.id)).toBeNull();
  });

  it("keeps the answer on disk when nobody watched", async () => {
    const { service, home } = await setup();
    const run = await service.start({ prompt: "hello" });
    run.close();
    for (let i = 0; i < 400 && service.working(run.conversation.id) !== null; i++) await new Promise((r) => setTimeout(r, 5));
    const { readMessages } = await import("../src");
    expect((await readMessages(home, run.conversation.id)).map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("stopAll ends every turn", async () => {
    const { service, slow } = await setup();
    await slow(true);
    const a = await service.start({ prompt: "a" });
    const b = await service.start({ prompt: "b" });
    service.stopAll();
    await read(a.events);
    await read(b.events);
    expect(service.running()).toEqual([]);
  });

  it("holds the global cap and names who holds the places", async () => {
    const { service, slow } = await setup({ maxConcurrent: 2 });
    await slow(true);
    const a = await service.start({ prompt: "alpha" });
    const b = await service.start({ prompt: "beta" });
    await expect(service.start({ prompt: "gamma" })).rejects.toMatchObject({ code: "chat-busy", message: expect.stringContaining("alpha") });
    service.stop(a.conversation.id);
    await read(a.events);
    const c = await service.start({ prompt: "gamma" });
    service.stopAll();
    await Promise.all([read(b.events), read(c.events)]);
  });

  it("holds a per-project cap so one project cannot take every place", async () => {
    const { service, slow, home, base } = await setup({ maxConcurrent: 3, maxPerProject: 1 });
    const checkout = path.join(base, "checkout");
    await mkdir(checkout, { recursive: true });
    await setLocalPath(home, "proj", checkout);
    await setLocalPath(home, "other", checkout);
    await slow(true);
    const a = await service.start({ prompt: "a", project: "proj" });
    await expect(service.start({ prompt: "b", project: "proj" })).rejects.toMatchObject({ code: "chat-busy", message: expect.stringContaining("proj") });
    const c = await service.start({ prompt: "c", project: "other" });
    service.stopAll();
    await Promise.all([read(a.events), read(c.events)]);
  });

  it("ends a silent turn as stuck", async () => {
    const { service, slow } = await setup({ idleMs: 400 });
    await slow(true);
    const run = await service.start({ prompt: "hello" });
    const events = await read(run.events);
    expect(events.at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("stopped answering") });
    expect(service.running()).toEqual([]);
  });

  it("keeps a silent turn alive while any tool is still running, even after another finished", async () => {
    // The idle limit is well above how long a busy machine can take to start the process, so only a tool that is really running can keep it alive.
    const { service, slow, fake } = await setup({ idleMs: 1500 });
    await slow(true);
    await fake.say([
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }, { type: "tool_use", id: "t2", name: "Bash", input: {} }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
    ]);
    const run = await service.start({ prompt: "hello" });
    for (let i = 0; i < 400 && service.working(run.conversation.id)?.activity !== "Bash"; i++) await new Promise((r) => setTimeout(r, 25));
    await new Promise((r) => setTimeout(r, 2200));
    expect(service.working(run.conversation.id)).toMatchObject({ activity: "Bash" });
    service.stop(run.conversation.id);
    const events = await read(run.events);
    expect(events.some((e) => e.type === "error" && e.message.includes("stopped answering"))).toBe(false);
  });

  it("records the process while it runs and forgets it after", async () => {
    const { service, home, slow } = await setup();
    await slow(true);
    const run = await service.start({ prompt: "hello" });
    const pids = new PidRegistry(home);
    for (let i = 0; i < 400 && (await pids.list()).length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(await pids.list()).toMatchObject([{ conversation: run.conversation.id }]);
    service.stop(run.conversation.id);
    await read(run.events);
    expect(await pids.list()).toEqual([]);
  });

  it("answers with a fresh session when the stored one is gone, without a restart", async () => {
    const { service, fake } = await setup();
    const first = await service.start({ prompt: "one" });
    await read(first.events);
    await fake.say([{ type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found with session ID: sess-1"] }], 2);
    await fake.say(answer("again", "sess-9"), 3);
    const second = await service.start({ conversation: first.conversation.id, prompt: "two" });
    expect((await read(second.events)).filter((e) => e.type === "error")).toEqual([]);
  });
});

describe("orphans", () => {
  it("looks only for our own claude in print mode", () => {
    expect(looksLikeOurClaude("/opt/homebrew/bin/claude -p --output-format stream-json --verbose -- hi")).toBe(true);
    expect(looksLikeOurClaude("/usr/bin/vim notes.txt")).toBe(false);
    expect(looksLikeOurClaude("claude --resume x")).toBe(false);
  });

  it("ends a recorded process that is still ours and leaves a reused id alone", async () => {
    const base = await tempDir("sf-sweep-");
    const home = await FactoryHome.init(path.join(base, "home"));
    const reg = new PidRegistry(home);
    await reg.add({ pid: 111, at: 1, conversation: "a" });
    await reg.add({ pid: 222, at: 1, conversation: "b" });
    await reg.add({ pid: 333, at: 1, conversation: "c" });
    const killed: number[] = [];
    const ended = await sweepOrphans(home, {
      commandOf: async (pid) => (pid === 111 ? "/bin/claude -p --output-format stream-json" : pid === 222 ? "/usr/bin/python3 server.py" : null),
      alive: () => false,
      kill: (pid) => void killed.push(pid),
    });
    expect(ended).toEqual([111]);
    expect(killed).toEqual([111]);
    expect(await reg.list()).toEqual([]);
  });
});

describe("orphans of a live server", () => {
  it("leaves the turns of a server that is still alive alone", async () => {
    const base = await tempDir("sf-sweep-live-");
    const home = await FactoryHome.init(path.join(base, "home"));
    const reg = new PidRegistry(home);
    await reg.add({ pid: 111, at: 1, conversation: "a", owner: 900 });
    await reg.add({ pid: 222, at: 1, conversation: "b", owner: 901 });
    const killed: number[] = [];
    const ended = await reg.sweep({
      commandOf: async () => "/bin/claude -p --output-format stream-json",
      alive: (pid) => pid === 900,
      kill: (pid) => void killed.push(pid),
    });
    expect(ended).toEqual([222]);
    expect(killed).toEqual([222]);
    expect(await reg.list()).toMatchObject([{ pid: 111, conversation: "a" }]);
  });
});

describe("saved transcript", () => {
  const msg = (role: "user" | "assistant", text: string) => ({ role, text, at: "2026-01-01T00:00:00Z" });

  it("holds the words in order", () => {
    const seed = buildSeed([msg("user", "hi"), msg("assistant", "hello")]);
    expect(seed.indexOf("Person: hi")).toBeLessThan(seed.indexOf("You: hello"));
    expect(seed).not.toContain("not shown");
  });

  it("keeps the latest messages and says what was left out", () => {
    const many = Array.from({ length: 60 }, (_, i) => msg(i % 2 === 0 ? "user" : "assistant", `line ${i}`));
    const seed = buildSeed(many);
    expect(seed).toContain("line 59");
    expect(seed).not.toContain("line 0\n");
    expect(seed).toContain("20 earlier messages are not shown");
  });

  it("caps its size", () => {
    expect(buildSeed([msg("user", "x".repeat(100_000))]).length).toBeLessThan(31_000);
  });
});
