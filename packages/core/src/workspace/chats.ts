import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { withoutApiEnv } from "../claude/login";
import { findOnPath } from "../doctor";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import { serial } from "../queue";
import { runCommand } from "../run-command";
import { readSettings } from "../settings";
import { runClaude } from "../workers/process";
import { getWorkspaceEntry } from "./store";

const ENTRY_ID = /^n-[0-9a-f]{8}$/;
const CHAT_ID = /^c-[0-9a-f]{8}$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEFAULT_TITLE = "New chat";
export const MAX_CHAT_MESSAGE_CHARS = 20_000;
const MAX_ANSWER_CHARS = 200_000;
const MAX_MESSAGES_SHOWN = 500;

export const ChatSchema = z.object({
  id: z.string().regex(CHAT_ID),
  entry: z.string().regex(ENTRY_ID),
  title: z.string().min(1).max(200),
  /** Claude Code's own id for the conversation, so the next message and a terminal can both carry on from it. */
  session_id: z.string().regex(SESSION_ID).nullable().default(null),
  status: z.enum(["idle", "running"]).default("idle"),
  turns: z.number().int().default(0),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
});
export type Chat = z.infer<typeof ChatSchema>;

export interface WorkspaceChatMessage {
  /** "note" is the factory speaking, such as a run that was stopped. It is never sent to Claude. */
  role: "user" | "assistant" | "note";
  text: string;
  at: string;
}
export interface ChatView extends Chat {
  messages: WorkspaceChatMessage[];
  /** What Claude is doing right now, while a message is being answered. */
  activity: string | null;
  /** The entry's working folder, where the chat runs. Null when it has none, and the chat then runs in a scratch folder. */
  directory: string | null;
}

const invalid = (m: string) => new FactoryError("chat-invalid", m);
const notFound = (m: string) => new FactoryError("chat-not-found", m);

/** Machine local, never exported: Claude's sessions live on this machine, so a chat cannot be carried to another one. */
const entryRoot = (home: FactoryHome, entry: string) => {
  if (!ENTRY_ID.test(entry)) throw notFound(`No workspace entry ${entry}`);
  return home.resolve(".local", "workspace-chats", entry);
};
const chatDir = (home: FactoryHome, entry: string, id: string) => {
  if (!CHAT_ID.test(id)) throw notFound(`No chat ${id}`);
  return path.join(entryRoot(home, entry), id);
};

async function readChat(home: FactoryHome, entry: string, id: string): Promise<Chat | null> {
  try {
    return ChatSchema.parse(parse(await readFile(path.join(chatDir(home, entry, id), "chat.yaml"), "utf8")));
  } catch (err) {
    if (err instanceof FactoryError) throw err;
    return null;
  }
}
const writeChat = (home: FactoryHome, c: Chat) => atomicWrite(path.join(chatDir(home, c.entry, c.id), "chat.yaml"), stringify(c));

async function readMessages(home: FactoryHome, entry: string, id: string): Promise<WorkspaceChatMessage[]> {
  let raw = "";
  try {
    raw = await readFile(path.join(chatDir(home, entry, id), "messages.jsonl"), "utf8");
  } catch {
    return [];
  }
  const out: WorkspaceChatMessage[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const m = JSON.parse(line) as WorkspaceChatMessage;
      if (["user", "assistant", "note"].includes(m.role) && typeof m.text === "string") out.push({ role: m.role, text: m.text, at: String(m.at ?? "") });
    } catch {
      // A line that was cut short by a crash is skipped.
    }
  }
  return out.slice(-MAX_MESSAGES_SHOWN);
}
const addMessage = (home: FactoryHome, entry: string, id: string, role: WorkspaceChatMessage["role"], text: string) =>
  appendFile(path.join(chatDir(home, entry, id), "messages.jsonl"), `${JSON.stringify({ role, text, at: new Date().toISOString() })}\n`, { mode: 0o600 });

/** Single quotes keep everything in a path literal, and a quote inside the path is closed, escaped and opened again. */
export const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

interface Active {
  cancel: () => void;
  done: Promise<void>;
  cancelled: boolean;
}

export interface ChatServiceDeps {
  home: FactoryHome;
  env?: NodeJS.ProcessEnv;
  /** The claude executable. Defaults to the one on the PATH. */
  bin?: string;
  /** Opens a file with the system, for the terminal. Only tests replace it. */
  open?: (file: string) => Promise<{ code: number }>;
  platform?: NodeJS.Platform;
  publish?: (e: { type: string; data?: unknown }) => void;
}

/**
 * Chats of a workspace entry. Each message is one headless Claude Code run that carries on the chat's own session, in the entry's working folder.
 * A headless run cannot answer Claude Code's permission prompts, so what needs one is refused and said so; the terminal is where those are answered.
 */
export class ChatService {
  private readonly active = new Map<string, Active>();
  private readonly activity = new Map<string, string>();

  constructor(private readonly deps: ChatServiceDeps) {}

  private get home(): FactoryHome {
    return this.deps.home;
  }
  private get env(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }
  private key = (entry: string, id: string) => `${entry}/${id}`;

  private emit(c: Chat): void {
    this.deps.publish?.({ type: "chat.updated", data: { id: c.id, entry: c.entry, status: c.status } });
  }

  private async view(c: Chat): Promise<ChatView> {
    const entry = await getWorkspaceEntry(this.home, c.entry).catch(() => null);
    return { ...c, messages: await readMessages(this.home, c.entry, c.id), activity: this.activity.get(this.key(c.entry, c.id)) ?? null, directory: entry?.directory ?? null };
  }

  private async load(entry: string, id: string): Promise<Chat> {
    await getWorkspaceEntry(this.home, entry);
    const c = await readChat(this.home, entry, id);
    if (!c) throw notFound(`No chat ${id}`);
    return c;
  }

  async list(entry: string): Promise<Chat[]> {
    await getWorkspaceEntry(this.home, entry);
    let names: string[] = [];
    try {
      names = (await readdir(entryRoot(this.home, entry))).filter((n) => CHAT_ID.test(n));
    } catch {
      return [];
    }
    const chats = (await Promise.all(names.map((n) => readChat(this.home, entry, n)))).filter((c): c is Chat => c !== null);
    return chats.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  async create(entry: string, title?: string): Promise<ChatView> {
    await getWorkspaceEntry(this.home, entry);
    const now = new Date().toISOString();
    const clean = (title ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    const chat = ChatSchema.parse({ id: `c-${randomBytes(4).toString("hex")}`, entry, title: clean || DEFAULT_TITLE, created_at: now, updated_at: now });
    await writeChat(this.home, chat);
    this.emit(chat);
    return this.view(chat);
  }

  async get(entry: string, id: string): Promise<ChatView> {
    return this.view(await this.load(entry, id));
  }

  /** Records the person's message and starts Claude on it. The answer arrives later, and the chat says it is running until then. */
  async send(entry: string, id: string, text: string): Promise<ChatView> {
    const message = text.replace(/\r\n?/g, "\n").trim();
    if (message === "") throw invalid("Write a message first");
    if (message.length > MAX_CHAT_MESSAGE_CHARS) throw invalid(`A message can be at most ${MAX_CHAT_MESSAGE_CHARS} characters`);
    const bin = this.deps.bin ?? (await findOnPath("claude", this.env.PATH ?? ""));
    if (!bin) throw new FactoryError("chat-unavailable", "Claude Code is not installed on this machine, so there is nobody to chat with");

    const key = this.key(entry, id);
    const running = await serial(key, async () => {
      const c = await this.load(entry, id);
      if (c.status === "running" || this.active.has(key)) throw new FactoryError("chat-conflict", "Claude is still answering the last message");
      const next: Chat = { ...c, status: "running", title: c.title === DEFAULT_TITLE ? message.split("\n")[0]!.slice(0, 60) : c.title, updated_at: new Date().toISOString() };
      await addMessage(this.home, entry, id, "user", message);
      await writeChat(this.home, next);
      const a: Active = { cancel: () => {}, done: Promise.resolve(), cancelled: false };
      this.active.set(key, a);
      a.done = this.run(next, message, bin, a).catch(() => undefined).finally(() => {
        this.active.delete(key);
        this.activity.delete(key);
      });
      return next;
    });
    this.emit(running);
    return this.view(running);
  }

  private async finish(c: Chat, patch: Partial<Chat>, role: WorkspaceChatMessage["role"] | null, text: string): Promise<void> {
    if (role) await addMessage(this.home, c.entry, c.id, role, text);
    const next: Chat = { ...((await readChat(this.home, c.entry, c.id)) ?? c), ...patch, status: "idle", updated_at: new Date().toISOString() };
    await serial(this.key(c.entry, c.id), () => writeChat(this.home, next));
    this.emit(next);
  }

  private async run(c: Chat, message: string, bin: string, a: Active): Promise<void> {
    const key = this.key(c.entry, c.id);
    const entry = await getWorkspaceEntry(this.home, c.entry);
    let cwd = entry.directory ?? null;
    if (cwd !== null && !(await stat(cwd).then((s) => s.isDirectory(), () => false))) {
      return this.finish(c, {}, "note", `The working folder ${cwd} is not there any more. Choose another one for this entry.`);
    }
    if (cwd === null) {
      cwd = path.join(entryRoot(this.home, c.entry), "scratch");
      await mkdir(cwd, { recursive: true });
    }
    const settings = (await readSettings(this.home)).workers;
    const sessionId = c.session_id ?? randomUUID();
    const args = [
      "-p",
      message.startsWith("-") ? `Message: ${message}` : message,
      "--output-format",
      "stream-json",
      "--verbose",
      ...(c.session_id ? ["--resume", c.session_id] : ["--session-id", sessionId]),
      "--permission-mode",
      "default",
    ];
    const run = runClaude({
      bin,
      args,
      cwd,
      env: withoutApiEnv(this.env),
      timeoutMs: settings.timeout_minutes * 60_000,
      transcript: path.join(chatDir(this.home, c.entry, c.id), "transcript.jsonl"),
      onUpdate: (s) => {
        if (s.activity && this.activity.get(key) !== s.activity) {
          this.activity.set(key, s.activity);
          this.emit({ ...c, status: "running" });
        }
      },
    });
    a.cancel = run.cancel;
    if (a.cancelled) run.cancel();
    const out = await run.done;
    const patch: Partial<Chat> = { session_id: out.summary.result || out.summary.session_id ? sessionId : c.session_id, turns: c.turns + out.summary.turns };
    if (out.why === "cancelled") return this.finish(c, patch, "note", "Stopped.");
    if (out.why === "timeout") return this.finish(c, patch, "note", `Stopped after ${settings.timeout_minutes} minutes without an answer.`);
    const res = out.summary.result;
    if (!res) {
      const why = out.code === 127 ? "Claude Code is not installed." : out.stderr.trim() !== "" ? `Claude Code ended without an answer: ${out.stderr.trim().slice(-300)}` : "Claude Code ended without an answer.";
      return this.finish(c, patch, "note", why);
    }
    if (res.text.trim() !== "") await addMessage(this.home, c.entry, c.id, res.is_error ? "note" : "assistant", res.text.slice(0, MAX_ANSWER_CHARS));
    else if (res.is_error) await addMessage(this.home, c.entry, c.id, "note", `Claude Code reported an error (${res.subtype ?? "unknown"}).`);
    if (out.summary.denials.length > 0) {
      await addMessage(
        this.home,
        c.entry,
        c.id,
        "note",
        `Claude wanted to do something that needs your permission, and a chat here cannot ask for it:\n${out.summary.denials.map((d) => `- ${d}`).join("\n")}\nContinue in Terminal to allow it.`,
      );
    }
    await this.finish(c, patch, null, "");
  }

  async cancel(entry: string, id: string): Promise<ChatView> {
    const a = this.active.get(this.key(entry, id));
    if (!a) throw new FactoryError("chat-conflict", "Nothing is running in this chat");
    a.cancelled = true;
    a.cancel();
    await a.done;
    return this.get(entry, id);
  }

  async remove(entry: string, id: string): Promise<void> {
    await this.load(entry, id);
    const a = this.active.get(this.key(entry, id));
    if (a) {
      a.cancelled = true;
      a.cancel();
      await a.done;
    }
    await rm(chatDir(this.home, entry, id), { recursive: true, force: true });
    this.deps.publish?.({ type: "chat.deleted", data: { id, entry } });
  }

  /** Stops an entry's chats and waits for them, so the entry's chats can be removed. */
  async stopEntry(entry: string): Promise<void> {
    const mine = [...this.active.entries()].filter(([k]) => k.startsWith(`${entry}/`)).map(([, a]) => a);
    for (const a of mine) {
      a.cancelled = true;
      a.cancel();
    }
    await Promise.all(mine.map((a) => a.done));
    await rm(entryRoot(this.home, entry), { recursive: true, force: true });
  }

  /** A chat the last run left running has no process any more. */
  async reconcile(): Promise<void> {
    let entries: string[] = [];
    try {
      entries = (await readdir(this.home.resolve(".local", "workspace-chats"))).filter((n) => ENTRY_ID.test(n));
    } catch {
      return;
    }
    for (const entry of entries) {
      for (const c of await this.list(entry).catch(() => [])) {
        if (c.status === "running") await this.finish(c, {}, "note", "This was interrupted when the factory stopped.");
      }
    }
  }

  async shutdown(): Promise<void> {
    const all = [...this.active.values()];
    for (const a of all) {
      a.cancelled = true;
      a.cancel();
    }
    await Promise.all(all.map((a) => a.done));
  }

  /**
   * The command that starts Claude Code in the entry's working folder, carrying on a chat's session when one is given.
   * On a Mac it is also opened in Terminal, through a small script the person can see, so nothing is typed into a shell for them.
   */
  async terminal(entry: string, chatId?: string): Promise<{ command: string; directory: string; opened: boolean }> {
    const e = await getWorkspaceEntry(this.home, entry);
    if (!e.directory) throw invalid("Choose a working folder for this entry first");
    let session: string | null = null;
    if (chatId) session = (await this.load(entry, chatId)).session_id;
    const claude = `claude${session ? ` --resume ${session}` : ""}`;
    const command = `cd ${shellQuote(e.directory)} && ${claude}`;
    if ((this.deps.platform ?? process.platform) !== "darwin") return { command, directory: e.directory, opened: false };

    const dir = this.home.resolve(".local", "terminal");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Scripts older than an hour have long since been run.
    for (const n of await readdir(dir).catch(() => [] as string[])) {
      const f = path.join(dir, n);
      if (n.endsWith(".command") && Date.now() - (await stat(f)).mtimeMs > 3_600_000) await rm(f, { force: true });
    }
    const file = path.join(dir, `${randomBytes(6).toString("hex")}.command`);
    await writeFile(file, `#!/bin/zsh\ncd -- ${shellQuote(e.directory)} || exit 1\nexec ${claude}\n`, { mode: 0o700 });
    await chmod(file, 0o700);
    const open = this.deps.open ?? ((f: string) => runCommand("open", ["-a", "Terminal", f], { timeoutMs: 15_000 }));
    return { command, directory: e.directory, opened: (await open(file)).code === 0 };
  }
}
