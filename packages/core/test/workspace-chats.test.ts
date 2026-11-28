import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ChatService, FactoryHome, createWorkspaceEntry, getWorkspaceEntry, shellQuote, updateWorkspaceEntry } from "../src";
import { type FakeMode, installFakeClaude } from "./fake-claude";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

async function setup(mode: FakeMode = "ok", opts: { platform?: NodeJS.Platform; noClaude?: boolean } = {}) {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  const bin = await installFakeClaude(base);
  const log = path.join(base, "calls.jsonl");
  await writeFile(log, "");
  const folder = path.join(base, "project");
  await mkdir(folder, { recursive: true });
  const opened: string[] = [];
  const events: { type: string }[] = [];
  const svc = new ChatService({
    home,
    ...(opts.noClaude ? { env: { PATH: "" } } : { bin, env: { ...process.env, FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_LOG: log } }),
    platform: opts.platform ?? "darwin",
    open: async (f) => {
      opened.push(f);
      return { code: 0 };
    },
    publish: (e) => events.push(e),
  });
  const entry = await createWorkspaceEntry(home, { title: "Vector DBs" });
  const calls = async () => (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; cwd: string; env: string[] });
  return { base, home, svc, entry, folder, calls, opened, events };
}

async function idle(svc: ChatService, entry: string, id: string) {
  for (let i = 0; i < 200; i++) {
    const c = await svc.get(entry, id);
    if (c.status === "idle") return c;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("chat did not finish");
}

describe("the working folder of an entry", () => {
  it("is stored as its real path, can be taken away, and only a folder that exists is accepted", async () => {
    const { home, entry, folder, base } = await setup();
    const set = await updateWorkspaceEntry(home, entry.id, { directory: folder });
    expect(set.directory).toBe(await realpath(folder));
    expect((await getWorkspaceEntry(home, entry.id)).directory).toBe(set.directory);

    expect((await updateWorkspaceEntry(home, entry.id, { directory: null })).directory).toBeUndefined();
    expect((await getWorkspaceEntry(home, entry.id)).directory).toBeUndefined();

    for (const bad of ["", "relative/path", path.join(base, "nope"), path.join(base, "calls.jsonl"), "/"]) {
      await expect(updateWorkspaceEntry(home, entry.id, { directory: bad })).rejects.toMatchObject({ code: "workspace-invalid" });
    }
    expect((await createWorkspaceEntry(home, { title: "With folder", directory: folder })).directory).toBe(set.directory);
  });
});

describe("chats", () => {
  it("answers in the working folder, asks claude for a session of its own, and carries on that session for the next message", async () => {
    const { home, svc, entry, folder, calls, events } = await setup("ok");
    await updateWorkspaceEntry(home, entry.id, { directory: folder });
    const chat = await svc.create(entry.id);
    expect(chat).toMatchObject({ title: "New chat", status: "idle", messages: [], session_id: null });

    const sent = await svc.send(entry.id, chat.id, "What is HNSW?");
    expect(sent.status).toBe("running");
    const first = await idle(svc, entry.id, chat.id);
    expect(first.title).toBe("What is HNSW?");
    expect(first.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(first.messages[1]?.text).toBe("hello");
    expect(first.session_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.directory).toBe(await realpath(folder));

    await svc.send(entry.id, chat.id, "And its tradeoffs?");
    const second = await idle(svc, entry.id, chat.id);
    expect(second.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(second.session_id).toBe(first.session_id);

    const [a, b] = await calls();
    const arg = (c: typeof a, name: string) => c?.args[(c?.args.indexOf(name) ?? -1) + 1];
    expect(a?.cwd).toBe(first.directory);
    expect(arg(a, "--session-id")).toBe(first.session_id);
    expect(a?.args).not.toContain("--resume");
    expect(arg(b, "--resume")).toBe(first.session_id);
    expect(b?.args).not.toContain("--session-id");
    for (const c of [a, b]) {
      expect(arg(c, "--permission-mode")).toBe("default");
      expect(c?.env).not.toContain("ANTHROPIC_API_KEY");
    }
    expect(events.some((e) => e.type === "chat.updated")).toBe(true);
    expect((await svc.list(entry.id)).map((c) => c.id)).toEqual([chat.id]);
    expect(await readdir(home.resolve(".local", "workspace-chats", entry.id))).toContain(chat.id);
  });

  it("runs in a scratch folder when the entry has no working folder", async () => {
    const { svc, entry, calls, home } = await setup("ok");
    const chat = await svc.create(entry.id, "Ideas");
    await svc.send(entry.id, chat.id, "Hello");
    const done = await idle(svc, entry.id, chat.id);
    expect(done.directory).toBeNull();
    expect(done.title).toBe("Ideas");
    expect((await calls())[0]?.cwd).toBe(path.join(await realpath(home.resolve(".local", "workspace-chats", entry.id)), "scratch"));
  });

  it("says what Claude was refused, since a chat cannot answer a permission prompt", async () => {
    const { svc, entry } = await setup("denied");
    const chat = await svc.create(entry.id);
    await svc.send(entry.id, chat.id, "Run the tests");
    const done = await idle(svc, entry.id, chat.id);
    const note = done.messages.find((m) => m.role === "note");
    expect(note?.text).toContain("Bash: npm test");
    expect(note?.text).toContain("Continue in Terminal");
  });

  it("refuses a second message while one is being answered, and a stop ends the run and says so", async () => {
    const { svc, entry } = await setup("hang");
    const chat = await svc.create(entry.id);
    await svc.send(entry.id, chat.id, "Think about it");
    await expect(svc.send(entry.id, chat.id, "Again")).rejects.toMatchObject({ code: "chat-conflict" });
    const stopped = await svc.cancel(entry.id, chat.id);
    expect(stopped.status).toBe("idle");
    expect(stopped.messages.at(-1)).toMatchObject({ role: "note", text: "Stopped." });
    await expect(svc.cancel(entry.id, chat.id)).rejects.toMatchObject({ code: "chat-conflict" });
  });

  it("tells the person when claude gave no answer or an error", async () => {
    const none = await setup("no-result");
    const c1 = await none.svc.create(none.entry.id);
    await none.svc.send(none.entry.id, c1.id, "Hi");
    expect((await idle(none.svc, none.entry.id, c1.id)).messages.at(-1)).toMatchObject({ role: "note" });

    const err = await setup("error");
    const c2 = await err.svc.create(err.entry.id);
    await err.svc.send(err.entry.id, c2.id, "Hi");
    expect((await idle(err.svc, err.entry.id, c2.id)).messages.at(-1)?.role).toBe("note");
  });

  it("refuses an empty or oversized message, a missing claude, and a chat that does not exist", async () => {
    const { svc, entry } = await setup("ok");
    const chat = await svc.create(entry.id);
    await expect(svc.send(entry.id, chat.id, "   ")).rejects.toMatchObject({ code: "chat-invalid" });
    await expect(svc.send(entry.id, chat.id, "x".repeat(20_001))).rejects.toMatchObject({ code: "chat-invalid" });
    await expect(svc.get(entry.id, "c-00000000")).rejects.toMatchObject({ code: "chat-not-found" });
    await expect(svc.get(entry.id, "../x")).rejects.toMatchObject({ code: "chat-not-found" });
    await expect(svc.create("n-00000000")).rejects.toMatchObject({ code: "workspace-not-found" });

    const none = await setup("ok", { noClaude: true });
    const c = await none.svc.create(none.entry.id);
    await expect(none.svc.send(none.entry.id, c.id, "Hi")).rejects.toMatchObject({ code: "chat-unavailable" });
  });

  it("removes a chat, and all of an entry's chats with the entry", async () => {
    const { svc, entry, home } = await setup("ok");
    const a = await svc.create(entry.id);
    const b = await svc.create(entry.id);
    await svc.remove(entry.id, a.id);
    expect((await svc.list(entry.id)).map((c) => c.id)).toEqual([b.id]);
    await svc.stopEntry(entry.id);
    await expect(stat(home.resolve(".local", "workspace-chats", entry.id))).rejects.toThrow();
  });
});

describe("opening Claude Code in Terminal", () => {
  it("opens a script that goes to the folder and carries on the chat's session, and returns the same command", async () => {
    const { svc, entry, folder, opened, home } = await setup("ok");
    await expect(svc.terminal(entry.id)).rejects.toMatchObject({ code: "chat-invalid" });
    const directory = (await updateWorkspaceEntry(home, entry.id, { directory: folder })).directory as string;

    const plain = await svc.terminal(entry.id);
    expect(plain).toEqual({ command: `cd ${shellQuote(directory)} && claude`, directory, opened: true });
    const script = await readFile(opened[0] as string, "utf8");
    expect(script).toBe(`#!/bin/zsh\ncd -- ${shellQuote(directory)} || exit 1\nexec claude\n`);
    expect((await stat(opened[0] as string)).mode & 0o777).toBe(0o700);

    const chat = await svc.create(entry.id);
    expect((await svc.terminal(entry.id, chat.id)).command).toBe(`cd ${shellQuote(directory)} && claude`);
    await svc.send(entry.id, chat.id, "Hi");
    const done = await idle(svc, entry.id, chat.id);
    const resumed = await svc.terminal(entry.id, chat.id);
    expect(resumed.command).toBe(`cd ${shellQuote(directory)} && claude --resume ${done.session_id}`);
    expect(await readFile(opened[2] as string, "utf8")).toContain(`exec claude --resume ${done.session_id}\n`);
  });

  it("does not open anything off a Mac, and quotes a folder name that holds a quote", async () => {
    const other = await setup("ok", { platform: "linux" });
    await updateWorkspaceEntry(other.home, other.entry.id, { directory: other.folder });
    const r = await other.svc.terminal(other.entry.id);
    expect(r.opened).toBe(false);
    expect(other.opened).toEqual([]);

    expect(shellQuote("/a/it's here")).toBe(`'/a/it'\\''s here'`);
    expect(shellQuote("/a/$(rm -rf ~)")).toBe("'/a/$(rm -rf ~)'");
  });
});
