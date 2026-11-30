import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApprovalBroker,
  type ChatEvent,
  FactoryChatService,
  ClaudeLoginReader,
  EDIT_TOOLS,
  FactoryHome,
  READ_ONLY_TOOLS,
  type ChatSpawn,
  approvalSettings,
  buildChatArgs,
  readMessages,
  setLocalPath,
  writeApprovalHook,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });
const login = new ClaudeLoginReader({ env: {}, cacheMs: 0, exec: async () => ({ code: 0, stdout: SIGNED_IN, stderr: "" }) });
const until = async (check: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 15));
  }
};

async function setup() {
  const base = await tempDir("sf-approve-");
  const home = await FactoryHome.init(path.join(base, "home"));
  const root = path.join(base, "proj");
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, "notes.md"), "# Notes\nOne two three.\n");
  const script = await writeApprovalHook(home);
  return { base, home, root, script };
}

/** Runs the hook the way Claude Code does: the call as JSON on stdin, the decision as JSON on stdout. */
function runHook(script: string, root: string, dir: string, call: object, wait = 20): Promise<{ decision?: string; reason?: string; raw: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, root, dir, String(wait)], { stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", () => {
      const parsed = out ? (JSON.parse(out) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }) : null;
      resolve({ decision: parsed?.hookSpecificOutput.permissionDecision, reason: parsed?.hookSpecificOutput.permissionDecisionReason, raw: out });
    });
    child.stdin.end(JSON.stringify(call));
  });
}
const write = (file_path: string, content: string, id = "toolu_1") => ({ tool_name: "Write", tool_use_id: id, tool_input: { file_path, content } });

describe("buildChatArgs for ask-edit", () => {
  it("offers Write and Edit but allows only reads, behind the hook, and never skips permissions", () => {
    const args = buildChatArgs({ prompt: "hi", resume: null, tools: "ask-edit", instructions: "", approvalSettings: '{"hooks":{}}' });
    expect(args[args.indexOf("--tools") + 1]).toBe([...READ_ONLY_TOOLS, ...EDIT_TOOLS].join(","));
    expect(args[args.indexOf("--allowedTools") + 1]).toBe(READ_ONLY_TOOLS.join(","));
    expect(args[args.indexOf("--settings") + 1]).toBe('{"hooks":{}}');
    expect(args.join(" ")).not.toMatch(/dangerously|--bare|Bash/);
  });

  it("will not build without a hook", () => {
    expect(() => buildChatArgs({ prompt: "hi", resume: null, tools: "ask-edit", instructions: "" })).toThrow();
  });

  it("wires the hook to Write and Edit only, with a timeout above the wait", () => {
    const s = JSON.parse(approvalSettings("/h/hook.mjs", "/p r/o", "/d"));
    expect(s.hooks.PreToolUse[0].matcher).toBe("Write|Edit");
    expect(s.hooks.PreToolUse[0].hooks[0].command).toContain("'/p r/o'");
    expect(s.hooks.PreToolUse[0].hooks[0].timeout).toBeGreaterThan(20 * 60);
  });
});

describe("the safety hook", () => {
  it("refuses a change outside the project, to a secret, or inside .git, without asking anyone", async () => {
    const { base, root, script } = await setup();
    const dir = path.join(base, "req");
    for (const target of [path.join(base, "outside.md"), path.join(root, ".env"), path.join(root, "keys", "a.pem"), path.join(root, ".git", "config"), "../escape.md"]) {
      const r = await runHook(script, root, dir, write(target, "x"));
      expect(r.decision, target).toBe("deny");
    }
    await expect(readdir(dir)).rejects.toThrow();
  });

  it("asks, and prints the person's answer", async () => {
    const { base, root, script } = await setup();
    const dir = path.join(base, "req");
    const pending = runHook(script, root, dir, write("new.md", "hello"));
    await until(async () => (await readdir(dir).catch(() => [] as string[])).includes("toolu_1.req.json"));
    const asked = JSON.parse(await readFile(path.join(dir, "toolu_1.req.json"), "utf8"));
    expect(asked).toMatchObject({ tool: "Write", abs: path.join(await (await import("node:fs/promises")).realpath(root), "new.md") });
    await writeFile(path.join(dir, "toolu_1.res.json"), JSON.stringify({ decision: "allow" }));
    expect((await pending).decision).toBe("allow");
  });

  it("refuses when nobody answers in time, and says so", async () => {
    const { base, root, script } = await setup();
    const dir = path.join(base, "req");
    const r = await runHook(script, root, dir, write("late.md", "x"), 0.4);
    expect(r.decision).toBe("deny");
    expect(await readdir(dir)).toContain("toolu_1.expired");
  });

  it("does nothing for a tool it does not watch", async () => {
    const { base, root, script } = await setup();
    const r = await runHook(script, root, path.join(base, "req"), { tool_name: "Read", tool_input: { file_path: "/etc/passwd" } });
    expect(r.raw).toBe("");
  });
});

describe("the approval broker", () => {
  async function watching() {
    const s = await setup();
    const broker = new ApprovalBroker(s.home, { pollMs: 15 });
    const events: ChatEvent[] = [];
    const dir = broker.dirFor("conv-1");
    const watcher = broker.watch({ conversation: "conv-1", root: s.root, dir, emit: (e) => events.push(e) });
    return { ...s, broker, events, dir, watcher };
  }

  it("shows a new file's card, saves nothing until allowed, and records the change when the tool finishes", async () => {
    const { root, script, broker, events, dir, watcher } = await watching();
    const hook = runHook(script, root, dir, write("docs/idea.md", "# Idea\n"));
    await until(() => broker.pending("conv-1").length === 1);
    expect(broker.pending("conv-1")[0]).toMatchObject({ id: "toolu_1", tool: "Write", path: "docs/idea.md", exists: false, before: null, after: "# Idea\n" });
    expect(events[0]).toMatchObject({ type: "approval" });
    await broker.resolve("conv-1", "toolu_1", "allow");
    expect((await hook).decision).toBe("allow");
    // Claude Code writes the file now, then reports the tool done.
    await mkdir(path.join(root, "docs"), { recursive: true });
    await writeFile(path.join(root, "docs", "idea.md"), "# Idea\n");
    await watcher.toolFinished("toolu_1", true);
    const resolved = events.find((e) => e.type === "approval_resolved");
    expect(resolved).toMatchObject({ outcome: "saved", path: "docs/idea.md", action: "created" });
    expect(broker.pending("conv-1")).toEqual([]);
    const latest = await broker.changes.latestByPath(root);
    expect(latest["docs/idea.md"]).toMatchObject({ action: "created", conversation: "conv-1" });
    await watcher.stop();
  });

  it("denies: the hook says no, and the card is resolved as not saved", async () => {
    const { root, script, broker, events, dir, watcher } = await watching();
    const hook = runHook(script, root, dir, write("a.md", "x"));
    await until(() => broker.pending("conv-1").length === 1);
    await broker.resolve("conv-1", "toolu_1", "deny");
    const r = await hook;
    expect(r.decision).toBe("deny");
    expect(r.reason).toMatch(/chose not to/);
    expect(events.find((e) => e.type === "approval_resolved")).toMatchObject({ outcome: "denied" });
    expect(watcher.outcomes).toEqual([{ id: "toolu_1", path: "a.md", outcome: "denied" }]);
    await watcher.stop();
  });

  it("builds the after-text of an Edit, and flags an edit whose text is gone", async () => {
    const { root, script, broker, dir, watcher } = await watching();
    const edit = (id: string, old_string: string) => ({ tool_name: "Edit", tool_use_id: id, tool_input: { file_path: path.join(root, "notes.md"), old_string, new_string: "TWO" } });
    const h1 = runHook(script, root, dir, edit("e1", "two"));
    const h2 = runHook(script, root, dir, edit("e2", "missing"));
    await until(() => broker.pending("conv-1").length === 2);
    const byId = Object.fromEntries(broker.pending("conv-1").map((p) => [p.id, p]));
    expect(byId.e1).toMatchObject({ exists: true, before: "# Notes\nOne two three.\n", after: "# Notes\nOne TWO three.\n" });
    expect(byId.e1?.problem).toBeUndefined();
    expect(byId.e2?.problem).toMatch(/not in the file/);
    await watcher.stop();
    expect((await h1).decision).toBe("deny");
    expect((await h2).decision).toBe("deny");
  });

  it("refuses to allow a file that changed after it was proposed", async () => {
    const { root, script, broker, dir, watcher } = await watching();
    const hook = runHook(script, root, dir, { tool_name: "Edit", tool_use_id: "e1", tool_input: { file_path: path.join(root, "notes.md"), old_string: "two", new_string: "2" } });
    await until(() => broker.pending("conv-1").length === 1);
    await writeFile(path.join(root, "notes.md"), "# Notes\nsomeone typed here\ntwo\n");
    await expect(broker.resolve("conv-1", "e1", "allow")).rejects.toMatchObject({ code: "file-conflict" });
    expect(broker.pending("conv-1")).toHaveLength(1);
    await broker.resolve("conv-1", "e1", "deny");
    expect((await hook).decision).toBe("deny");
    await watcher.stop();
  });

  it("marks a request expired when the hook gave up, and releases waiting hooks when the turn ends", async () => {
    const { root, script, broker, events, dir, watcher } = await watching();
    const late = await runHook(script, root, dir, write("late.md", "x", "late"), 0.3);
    expect(late.decision).toBe("deny");
    await until(() => events.some((e) => e.type === "approval_resolved" && e.id === "late"));
    expect(events.find((e) => e.type === "approval_resolved")).toMatchObject({ outcome: "expired" });

    const waiting = runHook(script, root, dir, write("b.md", "x", "b"));
    await until(() => broker.pending("conv-1").some((p) => p.id === "b"));
    await watcher.stop();
    expect((await waiting).decision).toBe("deny");
    expect(watcher.outcomes.at(-1)).toMatchObject({ id: "b", outcome: "expired" });
    expect(broker.pending("conv-1")).toEqual([]);
  });

  it("cannot answer something that is not waiting", async () => {
    const { broker, watcher } = await watching();
    await expect(broker.resolve("conv-1", "nope", "allow")).rejects.toMatchObject({ code: "chat-not-found" });
    await watcher.stop();
  });
});

describe("a chat that asks before changing files", () => {
  /** A stand-in for Claude Code that proposes one Write through the real hook and then, if allowed, writes the file. */
  function writer(file: string, content: string, seen: { args: string[]; cwd: string }[]): ChatSpawn {
    return async (_bin, args, opts) => {
      seen.push({ args, cwd: opts.cwd ?? "" });
      const settings = JSON.parse(args[args.indexOf("--settings") + 1] as string);
      const command = settings.hooks.PreToolUse[0].hooks[0].command as string;
      const line = (o: object) => opts.onLine(JSON.stringify(o));
      line({ type: "system", subtype: "init", session_id: "s1" });
      line({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id: "toolu_w", name: "Write" } } });
      const out = await new Promise<string>((resolve) => {
        const child = spawn("/bin/sh", ["-c", command], { stdio: ["pipe", "pipe", "ignore"] });
        let o = "";
        child.stdout.on("data", (d) => (o += d));
        child.on("close", () => resolve(o));
        child.stdin.end(JSON.stringify({ tool_name: "Write", tool_use_id: "toolu_w", tool_input: { file_path: path.join(opts.cwd ?? "", file), content } }));
      });
      const allowed = out.includes('"allow"');
      if (allowed) {
        await mkdir(path.dirname(path.join(opts.cwd ?? "", file)), { recursive: true });
        await writeFile(path.join(opts.cwd ?? "", file), content);
      }
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_w", is_error: !allowed }] } });
      line({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: allowed ? "Saved it." : "Understood." } } });
      line({ type: "result", is_error: false, result: "", total_cost_usd: 0.01, usage: {}, stop_reason: "end_turn" });
      return { code: 0, stderr: "", ended: null };
    };
  }

  async function chatSetup(seen: { args: string[]; cwd: string }[]) {
    const s = await setup();
    await setLocalPath(s.home, "proj", s.root);
    const service = new FactoryChatService({ home: s.home, login, env: {}, spawn: writer("docs/idea.md", "# Idea\n", seen) });
    return { ...s, service };
  }

  it("holds the Write until the person answers, saves it on Allow, and keeps the outcome with the answer", async () => {
    const seen: { args: string[]; cwd: string }[] = [];
    const { service, root, home } = await chatSetup(seen);
    const run = await service.start({ prompt: "Write down my idea", project: "proj", tools: "ask-edit", files: ["notes.md"] });
    const id = run.conversation.id;
    const events: ChatEvent[] = [];
    const reading = (async () => {
      for await (const e of run.events) events.push(e);
    })();
    await until(() => service.approvals.pending(id).length === 1);
    expect(service.working(id)?.approvals).toBe(1);
    expect(service.running()[0]?.approvals).toBe(1);
    await expect(readFile(path.join(root, "docs", "idea.md"), "utf8")).rejects.toThrow();
    await service.approvals.resolve(id, "toolu_w", "allow");
    await reading;
    expect(await readFile(path.join(root, "docs", "idea.md"), "utf8")).toBe("# Idea\n");
    expect(events.map((e) => e.type)).toContain("approval");
    expect(events.find((e) => e.type === "approval_resolved")).toMatchObject({ outcome: "saved", action: "created" });
    const messages = await readMessages(home, id);
    expect(messages[0]).toMatchObject({ role: "user", text: "Write down my idea", files: ["notes.md"] });
    expect(messages[1]?.changes?.[0]).toMatchObject({ path: "docs/idea.md", outcome: "saved", action: "created" });
    // The attached file is in front of Claude, and the instructions tell it a change needs a yes.
    const args = seen[0]?.args ?? [];
    expect(args.at(-1)).toContain("- notes.md");
    expect(args[args.indexOf("--append-system-prompt") + 1]).toContain("allows or declines");
    expect(args[args.indexOf("--tools") + 1]).toContain("Write");
    expect(service.approvals.pending(id)).toEqual([]);
  });

  it("writes nothing on Deny, and Claude is told", async () => {
    const seen: { args: string[]; cwd: string }[] = [];
    const { service, root, home } = await chatSetup(seen);
    const run = await service.start({ prompt: "Write down my idea", project: "proj", tools: "ask-edit" });
    const id = run.conversation.id;
    const reading = (async () => {
      for await (const _ of run.events);
    })();
    await until(() => service.approvals.pending(id).length === 1);
    await service.approvals.resolve(id, "toolu_w", "deny");
    await reading;
    await expect(readFile(path.join(root, "docs", "idea.md"), "utf8")).rejects.toThrow();
    expect((await readMessages(home, id))[1]?.changes).toEqual([{ id: "toolu_w", path: "docs/idea.md", outcome: "denied" }]);
  });

  it("refuses the mode without a project, and files that are not inside the project", async () => {
    const seen: { args: string[]; cwd: string }[] = [];
    const { service } = await chatSetup(seen);
    await expect(service.send({ prompt: "x", tools: "ask-edit" })).rejects.toMatchObject({ code: "chat-invalid" });
    await expect(service.send({ prompt: "x", project: "proj", files: ["../x"] })).rejects.toMatchObject({ code: "path-escape" });
    await expect(service.send({ prompt: "x", project: "proj", files: [".env"] })).rejects.toMatchObject({ code: "file-blocked" });
    await expect(service.send({ prompt: "x", files: ["notes.md"] })).rejects.toMatchObject({ code: "chat-invalid" });
    expect(seen).toEqual([]);
  });
});
