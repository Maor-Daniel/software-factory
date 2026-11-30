import { rmSync } from "node:fs";
import { mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";
import { ChangeLog } from "../files/changes";
import { SENSITIVE_SEGMENTS, realish, resolveInside, statOrNull } from "../files/guard";
import { currentHash, currentText } from "../files/service";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import type { ApprovalView, ChatChange, ChatEvent } from "./types";

/** How long the safety hook waits for a person before it refuses the change. Claude Code's own hook limit is set a little above it. */
export const APPROVAL_WAIT_SECONDS = 20 * 60;
const HOOK_TIMEOUT_SECONDS = APPROVAL_WAIT_SECONDS + 120;
/** Most characters of a file sent to the page for the preview. */
const PREVIEW_CHARS = 200_000;

/**
 * The hook that stops a Write or Edit until a person has answered. Claude Code runs it before the call and waits for it, which is what
 * gives `-p`, which cannot ask, a way to ask. It is plain JavaScript run by `node` so it needs nothing from the factory at run time.
 *
 * It does two jobs. A change outside the project folder, or to a file that looks like a secret, is refused at once and never shown to a
 * person. Any other change is written as a request file in the conversation's folder, and the hook waits for the answer file the factory
 * writes. It prints Claude Code's own allow or deny decision. If nobody answers in time it refuses, and the process being killed is a refusal too.
 */
export const APPROVAL_HOOK_SCRIPT = `import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

const [root, dir, waitSeconds] = process.argv.slice(2);
const SENSITIVE = ${JSON.stringify(SENSITIVE_SEGMENTS)}.map((s) => new RegExp(s, "i"));

function real(p) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...tail.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}
const inside = (child, base) => child === base || child.startsWith(base + path.sep);
function decide(decision, reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason } }));
  process.exit(0);
}

let raw = "";
process.stdin.on("data", (d) => (raw += d));
process.stdin.on("end", async () => {
  let call;
  try {
    call = JSON.parse(raw);
  } catch {
    return decide("deny", "The safety hook could not read the call, so it was refused.");
  }
  const tool = call.tool_name;
  if (tool !== "Write" && tool !== "Edit") return process.exit(0);
  const input = call.tool_input ?? {};
  const target = input.file_path;
  if (typeof target !== "string" || target === "") return decide("deny", "No file path was given.");
  const rootReal = real(root);
  const abs = real(path.isAbsolute(target) ? target : path.join(root, target));
  if (!inside(abs, rootReal)) return decide("deny", "Changes are only allowed inside the project folder: " + root);
  const segments = path.relative(rootReal, abs).split(path.sep);
  if (segments.some((s) => s === ".git" || SENSITIVE.some((re) => re.test(s)))) return decide("deny", "That file is kept private (it can hold a secret or is part of git), so it cannot be changed from the chat.");

  const id = String(call.tool_use_id || randomUUID()).replace(/[^A-Za-z0-9_-]/g, "_");
  const req = path.join(dir, id + ".req.json");
  const tmp = req + ".tmp";
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ id, tool, abs, input: { content: input.content, old_string: input.old_string, new_string: input.new_string, replace_all: input.replace_all === true } }));
  fs.renameSync(tmp, req);

  const res = path.join(dir, id + ".res.json");
  const deadline = Date.now() + Number(waitSeconds) * 1000;
  while (Date.now() < deadline) {
    try {
      const answer = JSON.parse(fs.readFileSync(res, "utf8"));
      if (answer.decision === "allow") return decide("allow", "Approved in the factory.");
      return decide("deny", typeof answer.reason === "string" ? answer.reason : "The person said no.");
    } catch {
      // not answered yet, or half written
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  try {
    fs.writeFileSync(path.join(dir, id + ".expired"), "");
  } catch {}
  decide("deny", "Nobody answered in time, so the change was not made.");
});
`;

export async function writeApprovalHook(home: FactoryHome): Promise<string> {
  const file = home.resolve(".local", "chat", "approval-hook.mjs");
  await atomicWrite(file, APPROVAL_HOOK_SCRIPT);
  return file;
}

/** The settings JSON for `--settings` that sends Write and Edit through the hook. */
export function approvalSettings(script: string, root: string, dir: string, waitSeconds: number = APPROVAL_WAIT_SECONDS): string {
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const command = `${q(process.execPath)} ${q(script)} ${q(root)} ${q(dir)} ${waitSeconds}`;
  return JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Write|Edit", hooks: [{ type: "command", command, timeout: waitSeconds === APPROVAL_WAIT_SECONDS ? HOOK_TIMEOUT_SECONDS : waitSeconds + 120 }] }] } });
}

interface Request {
  id: string;
  tool: "Write" | "Edit";
  abs: string;
  input: { content?: unknown; old_string?: unknown; new_string?: unknown; replace_all?: boolean };
}

interface Pending {
  view: ApprovalView;
  /** The file's hash when it was proposed, or "" when there was none. */
  hash: string;
  before: string | null;
  beforeTooBig: boolean;
  after: string;
  /** Allowed, and waiting for the tool to say it finished. */
  allowed: boolean;
}

export interface WatchOptions {
  conversation: string;
  root: string;
  dir: string;
  emit: (event: ChatEvent) => void;
}

const clip = (s: string): string => (s.length > PREVIEW_CHARS ? `${s.slice(0, PREVIEW_CHARS)}\n...` : s);

/**
 * Holds the changes Claude has asked to make and has not been answered, for every conversation. It is the source of truth: the stream of
 * events is only how a page learns of them, so a page that was reloaded rebuilds its cards from `pending`, not from what it saw.
 */
export class ApprovalBroker {
  private readonly pendingBy = new Map<string, Map<string, Pending>>();
  private readonly watchers = new Map<string, Watcher>();
  readonly changes: ChangeLog;

  constructor(
    private readonly home: FactoryHome,
    private readonly opts: { pollMs?: number } = {},
  ) {
    this.changes = new ChangeLog(home);
  }

  /** The folder a conversation's hook talks to the broker through. */
  dirFor(conversation: string): string {
    return this.home.resolve(".local", "chat", "approvals", conversation);
  }

  pending(conversation: string): ApprovalView[] {
    return [...(this.pendingBy.get(conversation)?.values() ?? [])].filter((p) => !p.allowed).map((p) => p.view);
  }

  /** Starts listening for the hook of one turn. Stop it when the turn ends: whatever is still waiting is refused. */
  watch(opts: WatchOptions): Watcher {
    this.watchers.get(opts.conversation)?.stop();
    rmSync(opts.dir, { recursive: true, force: true });
    const w = new Watcher(this, opts, this.opts.pollMs ?? 150);
    this.watchers.set(opts.conversation, w);
    this.pendingBy.set(opts.conversation, new Map());
    return w;
  }

  /** @internal */
  forget(conversation: string, w: Watcher): void {
    if (this.watchers.get(conversation) === w) {
      this.watchers.delete(conversation);
      this.pendingBy.delete(conversation);
    }
  }

  /** @internal */
  pendingMap(conversation: string): Map<string, Pending> {
    let m = this.pendingBy.get(conversation);
    if (!m) {
      m = new Map();
      this.pendingBy.set(conversation, m);
    }
    return m;
  }

  /** Answers one request. Allowing a file that changed since it was proposed is refused: the person would be approving something they did not see. */
  async resolve(conversation: string, id: string, decision: "allow" | "deny"): Promise<void> {
    const w = this.watchers.get(conversation);
    const p = this.pendingBy.get(conversation)?.get(id);
    if (!w || !p || p.allowed) throw new FactoryError("chat-not-found", "That change is no longer waiting for an answer");
    await w.answer(p, decision);
  }
}

export class Watcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private stopped = false;
  private readonly seen = new Set<string>();
  /** What happened to each change this turn, to be kept with the answer. */
  readonly outcomes: ChatChange[] = [];

  constructor(
    private readonly broker: ApprovalBroker,
    private readonly o: WatchOptions,
    pollMs: number,
  ) {
    this.timer = setInterval(() => void this.poll(), pollMs);
    this.timer.unref();
  }

  private get pending() {
    return this.broker.pendingMap(this.o.conversation);
  }

  async poll(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      const names = await readdir(this.o.dir).catch(() => [] as string[]);
      for (const name of names) {
        if (name.endsWith(".req.json")) {
          const id = name.slice(0, -".req.json".length);
          if (!this.seen.has(id)) {
            this.seen.add(id);
            await this.accept(path.join(this.o.dir, name), id);
          }
        } else if (name.endsWith(".expired")) {
          const id = name.slice(0, -".expired".length);
          const p = this.pending.get(id);
          if (p) this.finish(p, "expired");
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private async accept(file: string, id: string): Promise<void> {
    let req: Request;
    try {
      req = JSON.parse(await readFile(file, "utf8")) as Request;
    } catch {
      return;
    }
    try {
      const { rel, abs } = await resolveInside(this.o.root, path.relative(await realish(this.o.root), req.abs));
      const cur = await currentText(this.o.root, rel);
      const exists = (await statOrNull(abs))?.isFile() ?? false;
      const before = cur?.text ?? null;
      let after = "";
      let problem: string | undefined;
      if (req.tool === "Write") after = typeof req.input.content === "string" ? req.input.content : "";
      else if (before === null) problem = "Claude wants to edit a file that is not there, or is not text.";
      else {
        const oldS = typeof req.input.old_string === "string" ? req.input.old_string : "";
        const newS = typeof req.input.new_string === "string" ? req.input.new_string : "";
        const count = oldS === "" ? 0 : before.split(oldS).length - 1;
        if (count === 0) problem = "The text Claude wants to replace is not in the file any more.";
        else if (count > 1 && req.input.replace_all !== true) problem = "The text Claude wants to replace appears more than once.";
        after = problem ? before : req.input.replace_all === true ? before.split(oldS).join(newS) : before.replace(oldS, () => newS);
      }
      const view: ApprovalView = { id, conversation: this.o.conversation, tool: req.tool, path: rel, exists, before: before === null ? null : clip(before), after: clip(after), ...(problem ? { problem } : {}), at: new Date().toISOString() };
      this.pending.set(id, { view, hash: await currentHash(this.o.root, rel), before, beforeTooBig: exists && before === null, after, allowed: false });
      this.o.emit({ type: "approval", approval: view });
    } catch (err) {
      await this.reply(id, "deny", err instanceof FactoryError ? err.message : "That change could not be checked, so it was refused.");
    }
  }

  private async reply(id: string, decision: "allow" | "deny", reason?: string): Promise<void> {
    await mkdir(this.o.dir, { recursive: true });
    await atomicWrite(path.join(this.o.dir, `${id}.res.json`), JSON.stringify({ decision, ...(reason ? { reason } : {}) }));
  }

  /** The person's answer. */
  async answer(p: Pending, decision: "allow" | "deny"): Promise<void> {
    if (decision === "deny") {
      await this.reply(p.view.id, "deny", "The person chose not to make this change. Do not try again unless they ask.");
      this.finish(p, "denied");
      return;
    }
    const now = await currentHash(this.o.root, p.view.path);
    if (now !== p.hash) throw new FactoryError("file-conflict", `${p.view.path} changed after Claude proposed this, so it was not saved. Say no, and ask Claude again`);
    p.allowed = true;
    await this.reply(p.view.id, "allow");
  }

  private finish(p: Pending, outcome: ChatChange["outcome"], change?: { id: string; action: "created" | "edited" }): void {
    this.pending.delete(p.view.id);
    const done: ChatChange = { id: p.view.id, path: p.view.path, outcome, ...(change ? { change: change.id, action: change.action } : {}) };
    this.outcomes.push(done);
    this.o.emit({ type: "approval_resolved", ...done });
  }

  /** Told by the turn that the tool the person allowed has finished: the file is on disk, so record what changed. */
  async toolFinished(toolId: string, ok: boolean): Promise<void> {
    const p = this.pending.get(toolId.replace(/[^A-Za-z0-9_-]/g, "_"));
    if (!p || !p.allowed) return;
    if (!ok) return this.finish(p, "failed");
    try {
      const after = await currentText(this.o.root, p.view.path);
      const change = await this.broker.changes.record(this.o.root, { conversation: this.o.conversation, path: p.view.path, before: p.before, after: after?.text ?? null, beforeTooBig: p.beforeTooBig });
      this.finish(p, "saved", { id: change.id, action: change.action });
    } catch {
      this.finish(p, "saved");
    }
  }

  /** The turn is over. A request nobody answered is refused, so the hook (and Claude behind it) is released. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const p of [...this.pending.values()]) {
      if (!p.allowed) {
        await this.reply(p.view.id, "deny", "The conversation ended before this was answered.").catch(() => undefined);
        this.outcomes.push({ id: p.view.id, path: p.view.path, outcome: "expired" });
      } else {
        // Allowed, but the tool never reported back: say what the disk shows.
        const now = await currentHash(this.o.root, p.view.path).catch(() => p.hash);
        if (now !== p.hash) {
          const after = await currentText(this.o.root, p.view.path).catch(() => null);
          const change = await this.broker.changes.record(this.o.root, { conversation: this.o.conversation, path: p.view.path, before: p.before, after: after?.text ?? null, beforeTooBig: p.beforeTooBig }).catch(() => null);
          this.outcomes.push({ id: p.view.id, path: p.view.path, outcome: "saved", ...(change ? { change: change.id, action: change.action } : {}) });
        } else this.outcomes.push({ id: p.view.id, path: p.view.path, outcome: "failed" });
      }
    }
    this.broker.forget(this.o.conversation, this);
    // The answers are left for any hook still reading them. The next turn of this conversation clears the folder when it starts.
  }
}
