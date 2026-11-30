import { mkdir, stat } from "node:fs/promises";
import { ClaudeLoginReader, KEEP_API_ENV, withoutApiEnv } from "../claude/login";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { getLocalPaths } from "../projects";
import { type SkillsContext, listChatSkills } from "../skills";
import { StreamParser } from "./stream";
import { type ChatSpawn, spawnStreaming } from "./spawn-stream";
import { appendMessage, createConversation, deriveTitle, getConversation, readInstructions, saveMeta } from "./store";
import { type ChatEvent, type ChatMeta, type ChatToolMode, type ChatWorkerSpec, READ_ONLY_TOOLS } from "./types";

export const FACTORY_CHAT_MAX_PROMPT_CHARS = 50_000;
/** At most this many generations at once, so chat cannot starve the workers of the subscription's window. */
export const MAX_CONCURRENT_CHATS = 3;

export interface ChatSendInput {
  conversation?: string;
  prompt: string;
  /** A registered project to run in. Only for a new conversation: a conversation keeps its project. */
  project?: string | null;
  tools?: ChatToolMode;
  /** A skill to run this message with, by name. It must be one `listChatSkills` offers for the conversation's project. */
  skill?: string;
  /** Set only by factory code (the presentation and dreamer workers): runs the turn as an agent with its own tools and folder. */
  worker?: ChatWorkerSpec;
}

export interface ChatRun {
  conversation: ChatMeta;
  events: AsyncGenerator<ChatEvent>;
  /** Ends the generation, and the process behind it. */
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
}

/** The arguments for one turn. Pure, so the choices that matter (resume, tools, instructions) can be tested without a process. */
export function buildChatArgs(opts: { prompt: string; resume: string | null; tools: ChatToolMode; instructions: string; skill?: string | null; worker?: ChatWorkerSpec | null }): string[] {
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
  private readonly active = new Set<string>();
  private readonly bin: string;
  private readonly spawn: ChatSpawn;

  constructor(private readonly opts: ChatServiceOptions) {
    this.bin = opts.bin ?? "claude";
    this.spawn = opts.spawn ?? spawnStreaming;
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
    if (this.active.size >= MAX_CONCURRENT_CHATS) throw new FactoryError("chat-busy", "Several answers are being written already. Try again in a moment");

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
    const conversation = meta ?? (await createConversation(home, { prompt, project, tools: input.tools ?? "read-only", kind: worker?.kind }));
    if ((conversation.kind ?? "chat") !== (worker?.kind ?? "chat")) throw new FactoryError("chat-invalid", "This conversation does not belong to that worker");
    // A conversation keeps the tools it started with: widening them mid-way would surprise whoever opened it.
    const tools = conversation.tools;
    const instructions = worker?.skipInstructions ? "" : await readInstructions(home);

    this.active.add(conversation.id);
    const controller = new AbortController();
    const args = buildChatArgs({ prompt, resume: conversation.session_id, tools, instructions, skill, worker });
    const state = { started: false };
    return {
      conversation,
      abort: () => {
        controller.abort();
        // Events nobody ever started reading never reach the cleanup at the end of the run, so the place is given back here.
        if (!state.started) this.active.delete(conversation.id);
      },
      events: this.run({ conversation, prompt, skill, args, cwd, env: withoutApiEnv(env), signal: controller.signal, state, timeoutMs: worker?.timeoutMs ?? this.opts.timeoutMs }),
    };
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

  private async *run(job: { conversation: ChatMeta; prompt: string; skill: string | null; args: string[]; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; state: { started: boolean }; timeoutMs: number | undefined }): AsyncGenerator<ChatEvent> {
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

    try {
      await appendMessage(home, meta.id, { role: "user", text: job.prompt, at: new Date().toISOString(), ...(job.skill ? { skill: job.skill } : {}) });
      yield { type: "session", conversation: meta.id, session_id: sessionId };

      const finish = this.spawn(this.bin, job.args, {
        cwd: job.cwd,
        env: job.env,
        signal: job.signal,
        timeoutMs: job.timeoutMs,
        onLine: (line) => {
          for (const e of parser.parse(line)) {
            if (e.type === "session") {
              if (e.session_id) sessionId = e.session_id;
              continue; // already told the browser, with the conversation's own id
            }
            if (e.type === "text") answer += e.text;
            if (e.type === "done") {
              cost = e.cost_usd ?? 0;
              finished = true;
            }
            if (e.type === "error") {
              errorSent = true;
              push({ ...e, message: friendly(e.message, meta.session_id !== null) });
              continue;
            }
            push(e);
          }
        },
      }).finally(() => {
        over = true;
        wake?.();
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
      const result = await finish;

      // An error line from Claude Code was already passed on. Anything else that ended the turn badly is said here.
      let note: string | null = null;
      if (result.ended === "timeout") note = "The answer took too long and was stopped";
      else if (result.ended === "overflow") note = "The answer grew too large and was stopped";
      else if (result.ended === null && !finished && !errorSent) note = failureText(result.code, result.stderr, meta.session_id !== null);
      if (note !== null) yield { type: "error", code: "chat-failed", message: note };
    } finally {
      this.active.delete(meta.id);
      await this.record(meta, job.prompt, answer, sessionId, cost);
    }
  }

  /** Keeps what was said, even when the turn did not end well, and the session the next turn resumes. */
  private async record(meta: ChatMeta, prompt: string, answer: string, sessionId: string | null, cost: number): Promise<void> {
    const { home } = this.opts;
    const now = new Date().toISOString();
    try {
      await getConversation(home, meta.id);
      if (answer !== "") await appendMessage(home, meta.id, { role: "assistant", text: answer, at: now });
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
