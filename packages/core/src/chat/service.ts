import { mkdir, stat } from "node:fs/promises";
import { ClaudeLoginReader, KEEP_API_ENV, withoutApiEnv } from "../claude/login";
import { BackgroundRuns, type Subscription } from "../runs";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { getLocalPaths } from "../projects";
import { type SkillsContext, listChatSkills } from "../skills";
import { checkAttachments } from "../files/service";
import { ApprovalBroker, type Watcher, approvalSettings, writeApprovalHook } from "./approvals";
import { PidRegistry } from "./pids";
import { seededPrompt } from "./seed";
import { StreamParser } from "./stream";
import { type ChatSpawn, spawnStreaming } from "./spawn-stream";
import { appendMessage, createConversation, deriveTitle, getConversation, readInstructions, readMessages, saveMeta } from "./store";
import { type ChatChange, type ChatEvent, type ChatKind, type ChatMeta, type ChatToolMode, type ChatWorkerSpec, EDIT_TOOLS, READ_ONLY_TOOLS } from "./types";

export const FACTORY_CHAT_MAX_PROMPT_CHARS = 50_000;
/** The most project files one message can carry. */
export const MAX_ATTACHED_FILES = 10;
/** At most this many generations at once, chat and workers together, so they cannot use up the subscription's window. */
export const MAX_CONCURRENT_CHATS = 3;
/** At most this many at once for one project, so one project cannot take every place and starve the others. */
export const MAX_CHATS_PER_PROJECT = 2;
/** A turn that has printed nothing for this long is stuck, and ends instead of holding its place until the ceiling. */
export const IDLE_LIMIT_MS = 10 * 60_000;
/** The most the cap can be raised to, whatever is asked. */
export const HARD_MAX_CONCURRENT = 8;

export interface ChatSendInput {
  conversation?: string;
  prompt: string;
  /** A registered project to run in. Only for a new conversation: a conversation keeps its project. */
  project?: string | null;
  tools?: ChatToolMode;
  /** A skill to run this message with, by name. It must be one `listChatSkills` offers for the conversation's project. */
  skill?: string;
  /** Project files to put in front of Claude with this message, relative to the project folder. They must be ordinary files inside it. */
  files?: string[];
  /** Set only by factory code (the presentation and dreamer workers): runs the turn as an agent with its own tools and folder. */
  worker?: ChatWorkerSpec;
}

export interface ChatRun {
  conversation: ChatMeta;
  events: AsyncGenerator<ChatEvent>;
  /** Ends the generation, and the process behind it. */
  abort: () => void;
}

/** A chat turn that runs in the background. `events` is a view of it: `close` only stops watching, and only `abort` ends the turn. */
export interface ChatBackgroundRun {
  conversation: ChatMeta;
  events: Subscription<ChatEvent>;
  abort: () => void;
  close: () => void;
}

/** What is generating now. */
export interface ChatWorking {
  /** ISO time the turn started. */
  since: string;
  /** The tool in use, or null. */
  activity: string | null;
  /** How many changes Claude is waiting for a yes or no on. */
  approvals: number;
}

/** One generation that is running, whoever started it. */
export interface RunningTurn {
  conversation: string;
  kind: ChatKind;
  project: string | null;
  title: string;
  since: string;
  activity: string | null;
  approvals: number;
}

interface ActiveTurn {
  kind: ChatKind;
  project: string | null;
  title: string;
  startedAt: number;
  activity: string | null;
  /** The tools still running, by id: a turn is busy while any one is, whichever others have finished. */
  running: Map<string, string>;
  abort: () => void;
}

export interface ChatServiceOptions {
  home: FactoryHome;
  login: ClaudeLoginReader;
  /** The Claude Code program. */
  bin?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: ChatSpawn;
  timeoutMs?: number;
  /** Where skills live. Without it no skill can be chosen. */
  skills?: SkillsContext;
  /** How many turns may generate at once, chat and workers together. */
  maxConcurrent?: number;
  /** How many may generate at once for one project. */
  maxPerProject?: number;
  /** How long a turn may be silent before it is ended as stuck. */
  idleMs?: number;
  /** Holds the changes waiting for a person's yes. One is made when none is given. */
  approvals?: ApprovalBroker;
}

/** Said to Claude in a chat that may change files, so it explains a change in words the person can judge, and does not argue with a no. */
export const EDIT_NOTE =
  "You may create and edit files in this project with the Write and Edit tools. Each change is shown to the person, who allows or declines it before anything is saved, so say in plain words what a change is for. If a change is declined, do not try to make it again unless they ask. You cannot run commands in this chat.";

/** The line that tells Claude which files the person attached. Appended, so a skill's `/name` stays first. */
export function attachedFilesNote(files: string[]): string {
  return files.length === 0 ? "" : `\n\nThe person attached these files from the project folder (paths relative to it). Read them if they are relevant:\n${files.map((f) => `- ${f}`).join("\n")}`;
}

/** The arguments for one turn. Pure, so the choices that matter (resume, tools, instructions) can be tested without a process. */
export function buildChatArgs(opts: { prompt: string; resume: string | null; tools: ChatToolMode; instructions: string; skill?: string | null; worker?: ChatWorkerSpec | null; approvalSettings?: string }): string[] {
  const args = ["-p", "--output-format", "stream-json", "--include-partial-messages", "--verbose"];
  if (opts.resume) args.push("--resume", opts.resume);
  // Appended, never replacing: Claude Code keeps its own behaviour and the user's CLAUDE.md, skills and agents load as they always do.
  if (opts.instructions.trim() !== "") args.push("--append-system-prompt", opts.instructions);
  // -p cannot ask for approval, so what is not listed here is not available at all. `--` keeps a prompt that starts with a dash a prompt.
  if (opts.worker) {
    const w = opts.worker;
    args.push("--agents", w.agentsJson, "--agent", w.agent);
    if (w.settingsJson !== undefined) args.push("--settings", w.settingsJson);
    for (const dir of w.addDirs ?? []) args.push("--add-dir", dir);
    // What is not allowed here is refused rather than asked about, as -p cannot ask. The hook in the settings narrows Bash and writes further.
    args.push("--tools", w.tools.join(","), "--allowedTools", w.allowedTools.join(","));
  } else if (opts.tools === "ask-edit") {
    // Write and Edit are offered but never allowed outright: the hook in the settings holds each one until a person answers, and refuses it if nobody does.
    if (opts.approvalSettings === undefined) throw new Error("A chat that may edit files needs its approval hook");
    args.push("--settings", opts.approvalSettings, "--tools", [...READ_ONLY_TOOLS, ...EDIT_TOOLS].join(","), "--allowedTools", READ_ONLY_TOOLS.join(","));
  } else if (opts.tools === "none") args.push("--tools", "");
  else args.push("--tools", READ_ONLY_TOOLS.join(","), "--allowedTools", READ_ONLY_TOOLS.join(","));
  // A chosen skill goes in as `/name text`, which Claude Code resolves itself, so supporting files and frontmatter behave as in the terminal.
  const prompt = opts.skill ? `/${opts.skill} ${opts.prompt}` : opts.prompt;
  args.push("--permission-mode", "default", "--", prompt);
  return args;
}

/**
 * Runs a chat turn through the user's own Claude Code, so the answer comes from the signed-in subscription and is shaped by the same
 * CLAUDE.md, skills, agents and commands the factory manages. It never uses an API key and never reads a credential.
 */
export class FactoryChatService {
  /** Every generation in progress, whoever started it: this is the one place the caps are counted. */
  private readonly active = new Map<string, ActiveTurn>();
  /** The chats that run in the background. They belong to the server, so a closed tab or another page does not end them. */
  private readonly runs = new BackgroundRuns<ChatEvent>({
    merge: (prev, next) => (prev.type === "text" && next.type === "text" ? { type: "text", text: prev.text + next.text } : null),
    describe: (e) => (e.type === "tool" ? (e.status === "running" ? e.name : null) : undefined),
  });
  private readonly bin: string;
  private readonly spawn: ChatSpawn;
  private readonly pids: PidRegistry;
  /** The changes Claude has asked to make and nobody has answered yet. */
  readonly approvals: ApprovalBroker;

  constructor(private readonly opts: ChatServiceOptions) {
    this.bin = opts.bin ?? "claude";
    this.spawn = opts.spawn ?? spawnStreaming;
    this.pids = new PidRegistry(opts.home);
    this.approvals = opts.approvals ?? new ApprovalBroker(opts.home);
  }

  private get maxConcurrent(): number {
    return Math.min(Math.max(1, this.opts.maxConcurrent ?? MAX_CONCURRENT_CHATS), HARD_MAX_CONCURRENT);
  }

  /** Every turn that is generating now, for the panel that lists and stops them. */
  running(): RunningTurn[] {
    return [...this.active.entries()].map(([conversation, t]) => ({ conversation, kind: t.kind, project: t.project, title: t.title, since: new Date(t.startedAt).toISOString(), activity: t.activity, approvals: this.approvals.pending(conversation).length }));
  }

  /** What a chat is doing, or null when it is idle. */
  working(id: string): ChatWorking | null {
    const t = this.active.get(id);
    return t ? { since: new Date(t.startedAt).toISOString(), activity: t.activity, approvals: this.approvals.pending(id).length } : null;
  }

  /** The conversations that are generating now, by id. */
  workingNow(): Record<string, ChatWorking> {
    const out: Record<string, ChatWorking> = {};
    for (const id of this.active.keys()) out[id] = this.working(id) as ChatWorking;
    return out;
  }

  /** Watches the chat turn that is running for a conversation, from its first event. Null when it is idle. */
  watch(id: string): Subscription<ChatEvent> | null {
    return this.runs.subscribe(id);
  }

  /** Ends the turn that is running for a conversation, and the process behind it. Returns whether there was one. */
  stop(id: string): boolean {
    const t = this.active.get(id);
    if (!t) return false;
    t.abort();
    return true;
  }

  /** Ends every turn. For shutdown: a process must not outlive the server that was paying attention to it. */
  stopAll(): void {
    for (const t of this.active.values()) t.abort();
  }

  /** Ends the processes an earlier server left running when it was killed hard. Run once at start. */
  sweepOrphans(): Promise<number[]> {
    return this.pids.sweep({ bin: this.bin });
  }

  /**
   * Starts a chat turn that belongs to the server: it is read in the background whether or not anyone watches, so leaving the page does not
   * end it. Everything that can be refused is refused here, so the caller can answer with a status before it streams.
   */
  async start(input: ChatSendInput): Promise<ChatBackgroundRun> {
    const run = await this.send(input);
    this.runs.start(run.conversation.id, run.events, run.abort);
    const events = this.runs.subscribe(run.conversation.id) as Subscription<ChatEvent>;
    return { conversation: run.conversation, events, abort: run.abort, close: events.close };
  }

  /**
   * Checks everything that can be checked before a word is generated, and throws a FactoryError for it, so the caller can answer with a
   * proper status. The generation itself runs as the returned events are read.
   */
  async send(input: ChatSendInput): Promise<ChatRun> {
    const { home } = this.opts;
    const prompt = input.prompt.trim();
    if (prompt === "") throw new FactoryError("chat-invalid", "Type something to ask");
    if (prompt.length > FACTORY_CHAT_MAX_PROMPT_CHARS) throw new FactoryError("chat-invalid", `A message can be at most ${FACTORY_CHAT_MAX_PROMPT_CHARS} characters`);

    const meta = input.conversation ? await getConversation(home, input.conversation) : null;
    if (meta && this.active.has(meta.id)) throw new FactoryError("chat-busy", "This conversation is still answering");
    this.assertRoom(meta ? meta.project : (input.worker ? null : (input.project ?? null)));

    const login = await this.opts.login.read();
    const env = this.opts.env ?? process.env;
    if (!login.subscription && env[KEEP_API_ENV] !== "1") {
      throw new FactoryError("chat-unavailable", login.problem ?? "Claude Code is not signed in to the claude.ai subscription");
    }

    const project = meta ? meta.project : (input.project ?? null);
    const skill = input.skill ?? null;
    if (skill !== null) await this.assertSkill(skill, project);
    const worker = input.worker ?? null;
    const cwd = worker ? worker.cwd : await this.workingDir(project);
    const wanted = input.files ?? [];
    if (wanted.length > MAX_ATTACHED_FILES) throw new FactoryError("chat-invalid", `At most ${MAX_ATTACHED_FILES} files can be attached to one message`);
    if (wanted.length > 0 && (worker || project === null)) throw new FactoryError("chat-invalid", "Files can only be attached in a chat that belongs to a project");
    const files = wanted.length > 0 ? await checkAttachments(cwd, wanted) : [];
    const conversation = meta ?? (await createConversation(home, { prompt, project, tools: input.tools ?? "read-only", kind: worker?.kind }));
    if ((conversation.kind ?? "chat") !== (worker?.kind ?? "chat")) throw new FactoryError("chat-invalid", "This conversation does not belong to that worker");
    // A conversation keeps the tools it started with: widening them mid-way would surprise whoever opened it.
    const tools = conversation.tools;
    if (tools === "ask-edit" && (worker || project === null)) throw new FactoryError("chat-invalid", "Claude can only change files in a chat that belongs to a project");
    let instructions = worker?.skipInstructions ? "" : await readInstructions(home);
    let approval: { dir: string; settingsJson: string } | null = null;
    if (tools === "ask-edit" && !worker) {
      instructions = [instructions.trim(), EDIT_NOTE].filter((t) => t !== "").join("\n\n");
      const dir = this.approvals.dirFor(conversation.id);
      approval = { dir, settingsJson: approvalSettings(await writeApprovalHook(home), cwd, dir) };
    }
    const toClaude = prompt + attachedFilesNote(files);

    const controller = new AbortController();
    this.active.set(conversation.id, { kind: conversation.kind ?? "chat", project: conversation.project, title: conversation.title, startedAt: Date.now(), activity: null, running: new Map(), abort: () => controller.abort() });
    const args = buildChatArgs({ prompt: toClaude, resume: conversation.session_id, tools, instructions, skill, worker, approvalSettings: approval?.settingsJson });
    const state = { started: false };
    return {
      conversation,
      abort: () => {
        controller.abort();
        // Events nobody ever started reading never reach the cleanup at the end of the run, so the place is given back here.
        if (!state.started) this.active.delete(conversation.id);
      },
      events: this.run({ conversation, prompt, toClaude, skill, files, args, cwd, env: withoutApiEnv(env), signal: controller.signal, state, timeoutMs: worker?.timeoutMs ?? this.opts.timeoutMs, tools, instructions, worker, approval }),
    };
  }

  /** Refuses a turn when the places are taken, and says which conversations hold them so the person can stop one. */
  private assertRoom(project: string | null): void {
    const named = (list: [string, ActiveTurn][]) => list.map(([, t]) => `"${t.title}"`).join(", ");
    const all = [...this.active.entries()];
    if (all.length >= this.maxConcurrent) {
      throw new FactoryError("chat-busy", `${all.length} sessions are working already (${named(all)}). Stop one, or wait for one to finish`);
    }
    if (project !== null) {
      const same = all.filter(([, t]) => t.project === project);
      const limit = this.opts.maxPerProject ?? MAX_CHATS_PER_PROJECT;
      if (same.length >= limit) throw new FactoryError("chat-busy", `${same.length} sessions are working in ${project} already (${named(same)}). Stop one, or wait for one to finish`);
    }
  }

  /** A skill can only be run when the person could have picked it: it is in this project's folder or the global one, and installed. */
  private async assertSkill(name: string, project: string | null): Promise<void> {
    const { skills } = this.opts;
    const offered = skills ? await listChatSkills(skills, project) : [];
    if (!offered.some((s) => s.name === name)) throw new FactoryError("chat-invalid", `There is no skill called ${name} to use here`);
  }

  private async workingDir(project: string | null): Promise<string> {
    const { home } = this.opts;
    if (project === null) {
      // A neutral, empty folder: never the factory home, which holds the API token.
      const dir = home.resolve(".local", "chat-cwd");
      await mkdir(dir, { recursive: true });
      return dir;
    }
    const checkout = (await getLocalPaths(home))[project];
    if (!checkout) throw new FactoryError("chat-invalid", `The project ${project} has no checkout on this machine`);
    if (!(await stat(checkout).then((s) => s.isDirectory(), () => false))) throw new FactoryError("chat-invalid", `The checkout of ${project} is not there: ${checkout}`);
    return checkout;
  }

  private async *run(job: { conversation: ChatMeta; prompt: string; toClaude: string; skill: string | null; files: string[]; approval: { dir: string; settingsJson: string } | null; args: string[]; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; state: { started: boolean }; timeoutMs: number | undefined; tools: ChatToolMode; instructions: string; worker: ChatWorkerSpec | null }): AsyncGenerator<ChatEvent> {
    const { home } = this.opts;
    const { conversation: meta } = job;
    job.state.started = true;
    const queue: ChatEvent[] = [];
    let wake: (() => void) | null = null;
    let over = false;
    const push = (e: ChatEvent) => {
      queue.push(e);
      wake?.();
    };

    const parser = new StreamParser();
    let answer = "";
    let sessionId = meta.session_id;
    let cost = 0;
    let errorSent = false;
    let finished = false;
    let lost = false;
    let pidOfRun: number | null = null;
    let watcher: Watcher | null = null;
    let changes: ChatChange[] = [];
    const pidWrites: Promise<void>[] = [];
    const settling: Promise<void>[] = [];
    let resumed = meta.session_id !== null;
    const idleMs = this.opts.idleMs ?? IDLE_LIMIT_MS;

    try {
      // What was said before this message, read before it is stored: it is what a fresh session is given if the old one is gone.
      const before = resumed ? await readMessages(home, meta.id).catch(() => []) : [];
      await appendMessage(home, meta.id, { role: "user", text: job.prompt, at: new Date().toISOString(), ...(job.skill ? { skill: job.skill } : {}), ...(job.files.length > 0 ? { files: job.files } : {}) });
      if (job.approval) watcher = this.approvals.watch({ conversation: meta.id, root: job.cwd, dir: job.approval.dir, emit: push });
      yield { type: "session", conversation: meta.id, session_id: sessionId };

      let args = job.args;
      let result: Awaited<ReturnType<ChatSpawn>> | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        over = false;
        lost = false;
        this.active.get(meta.id)?.running.clear();
        const finish = this.spawn(this.bin, args, {
          cwd: job.cwd,
          env: job.env,
          signal: job.signal,
          timeoutMs: job.timeoutMs,
          idleMs,
          busy: () => (this.active.get(meta.id)?.running.size ?? 0) > 0,
          onPid: (pid) => {
            pidWrites.push(this.pids.add({ pid, at: Date.now(), conversation: meta.id }));
            pidOfRun = pid;
          },
          onLine: (line) => {
            for (const e of parser.parse(line)) {
              if (e.type === "session") {
                if (e.session_id) sessionId = e.session_id;
                continue; // already told the browser, with the conversation's own id
              }
              if (e.type === "tool") {
                const turn = this.active.get(meta.id);
                if (turn) {
                  if (e.status === "running") turn.running.set(e.id, e.name);
                  else turn.running.delete(e.id);
                  turn.activity = [...turn.running.values()].at(-1) ?? null;
                }
                // A change the person allowed is on disk once its tool reports back: that is when it is recorded, and the card is resolved.
                if (e.status !== "running" && watcher) {
                  const w = watcher;
                  const ok = e.status === "done";
                  settling.push(w.poll().then(() => w.toolFinished(e.id, ok)));
                }
              }
              if (e.type === "text") answer += e.text;
              if (e.type === "done") {
                cost = e.cost_usd ?? 0;
                finished = true;
              }
              if (e.type === "error") {
                // The session is gone: it is not an error for the person, the turn is run again from the saved words below.
                if (resumed && attempt === 0 && LOST_SESSION.test(e.message)) {
                  lost = true;
                  continue;
                }
                errorSent = true;
                push({ ...e, message: friendly(e.message, resumed) });
                continue;
              }
              push(e);
            }
          },
        }).finally(() => {
          over = true;
          wake?.();
          if (pidOfRun !== null) pidWrites.push(this.pids.remove(pidOfRun));
          pidOfRun = null;
        });

        for (;;) {
          const next = queue.shift();
          if (next) {
            yield next;
            continue;
          }
          if (over) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
        result = await finish;
        // A change the person allowed is settled once its tool has reported back. Its card is resolved before the stream ends, not after.
        await Promise.allSettled(settling);
        for (let next = queue.shift(); next; next = queue.shift()) yield next;
        const staleSession = resumed && attempt === 0 && !finished && result.ended === null && (lost || LOST_SESSION.test(result.stderr));
        if (!staleSession) break;
        // Claude Code no longer has the session (it cleans old ones). Start a fresh one, told what was said, so the person is not sent away.
        resumed = false;
        sessionId = null;
        args = buildChatArgs({ prompt: seededPrompt(before, job.prompt) + attachedFilesNote(job.files), resume: null, tools: job.tools, instructions: job.instructions, skill: job.skill, worker: job.worker, approvalSettings: job.approval?.settingsJson });
        yield { type: "status", status: "continuing from the saved transcript" };
      }
      if (result === null) return;

      // An error line from Claude Code was already passed on. Anything else that ended the turn badly is said here.
      let note: string | null = null;
      if (result.ended === "timeout") note = "The answer took too long and was stopped";
      else if (result.ended === "idle") note = "Claude stopped answering for too long, so the turn was ended. Send the message again";
      else if (result.ended === "overflow") note = "The answer grew too large and was stopped";
      else if (result.ended === null && !finished && !errorSent) note = failureText(result.code, result.stderr, resumed);
      if (note !== null) yield { type: "error", code: "chat-failed", message: note };
    } finally {
      // Kept busy until the words are on disk: a page that sees the turn end and reads the conversation must find the answer there.
      try {
        await Promise.all(pidWrites);
        await Promise.allSettled(settling);
        if (watcher) {
          await watcher.stop();
          changes = watcher.outcomes;
        }
        await this.record(meta, job.prompt, answer, sessionId, cost, changes);
      } finally {
        this.active.delete(meta.id);
      }
    }
  }

  /** Keeps what was said, even when the turn did not end well, and the session the next turn resumes. */
  private async record(meta: ChatMeta, prompt: string, answer: string, sessionId: string | null, cost: number, changes: ChatChange[] = []): Promise<void> {
    const { home } = this.opts;
    const now = new Date().toISOString();
    try {
      await getConversation(home, meta.id);
      if (answer !== "" || changes.length > 0) await appendMessage(home, meta.id, { role: "assistant", text: answer, at: now, ...(changes.length > 0 ? { changes } : {}) });
      await saveMeta(home, {
        ...meta,
        title: meta.turns === 0 ? deriveTitle(prompt) : meta.title,
        session_id: sessionId,
        cost_usd: meta.cost_usd + cost,
        turns: meta.turns + 1,
        updated_at: now,
      });
    } catch {
      // The conversation was deleted while it was answering. There is nothing left to keep it in.
    }
  }
}

const LOST_SESSION = /no conversation found/i;
const LOST_SESSION_TEXT = "Claude Code no longer has this conversation's session, so it cannot continue it. Start a new chat. The messages here are kept";

/** What Claude Code said, in words for a person where it is a failure we know. */
function friendly(message: string, resumed: boolean): string {
  return resumed && LOST_SESSION.test(message) ? LOST_SESSION_TEXT : message;
}

function failureText(code: number, stderr: string, resumed: boolean): string {
  if (code === 127) return "Claude Code is not installed, or is not on the PATH of the factory server";
  if (resumed && LOST_SESSION.test(stderr)) return LOST_SESSION_TEXT;
  const last = stderr.split("\n").filter((l) => l.trim() !== "").slice(-3).join(" ").slice(0, 400);
  return last !== "" ? `Claude Code stopped before it answered: ${last}` : `Claude Code stopped before it answered (exit code ${code})`;
}
