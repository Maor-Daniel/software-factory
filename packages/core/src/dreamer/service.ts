import { mkdir } from "node:fs/promises";
import type { ChatRun, FactoryChatService } from "../chat/service";
import { appendMessage, createConversation, deleteConversation, deriveTitle, readMessages } from "../chat/store";
import type { ChatWorkerSpec } from "../chat/types";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import type { PipelineService } from "../pipeline/service";
import { BackgroundRuns, type Subscription } from "../runs";
import { dreamerAgentsJson, seedDreamerPrompt } from "./agent";
import { applyDream, parseDream } from "./parse";
import { createDreamRecord, deleteDreamRecord, dreamerCwd, getDream, listDreams, saveDream } from "./store";
import { DreamBriefSchema, DREAMER_AGENT, DREAM_TOPICS, type DreamEvent, type DreamMessage, type DreamMeta, PromoteSchema, type PromoteInput } from "./types";

/** The tools of the worker: the web, and nothing that reads a file, writes one or runs a command. So it needs no hook to keep it in a folder. */
export const DREAMER_TOOLS = ["WebSearch", "WebFetch"] as const;

/** The first words of every dream. Canned, so a new dream is instant and costs nothing: no model is called to say hello. */
export const OPENING_TEXT =
  "Hi, I'm Dreamer. Tell me about an idea and I'll help you shape it into a short brief and tell you if it looks feasible. I ask one question at a time. You can answer in your own words, or say you are not sure and I will suggest something.";
export const OPENING_ASK = {
  type: "single",
  question: "What is this idea about?",
  options: ["Something slow or manual that I want to automate", "A product or feature that I want to build", "A tool for my own team"],
  allowOther: true,
} as const;
const OPENING_MESSAGE = `${OPENING_TEXT}\n\n\`\`\`ask\n${JSON.stringify(OPENING_ASK)}\n\`\`\``;

const STATE_OPEN = "[dreamer-state]";
const STATE_CLOSE = "[/dreamer-state]";

/** What the worker is told with every message: the checklist, the last topic asked and the brief, which the person may have edited. */
export function stateBlock(dream: DreamMeta, interrupted = false): string {
  const coverage = DREAM_TOPICS.map((t) => `${t}=${dream.coverage[t]}`).join(", ");
  const last = dream.asked[dream.asked.length - 1] ?? "none";
  return `${STATE_OPEN}\ncoverage: ${coverage}\nlast asked: ${last}\nbrief: ${JSON.stringify(dream.brief)}\n${interrupted ? "note: your last reply was cut off before its dream block, so the state above is behind. Read the conversation and record what the person said in the dream block of this reply.\n" : ""}${STATE_CLOSE}`;
}

/** The message as a person typed it, without the state block that was added for the worker. */
export function withoutState(text: string): string {
  const at = text.lastIndexOf(`\n\n${STATE_OPEN}\n`);
  return at >= 0 && text.trimEnd().endsWith(STATE_CLOSE) ? text.slice(0, at) : text;
}

export interface DreamTurnInput {
  prompt: string;
}

/** A turn that is running in the background. `events` is a view of it: `close` only stops watching, and only `abort` ends the turn. */
export interface DreamRun {
  dream: DreamMeta;
  events: Subscription<DreamEvent>;
  abort: () => void;
  close: () => void;
}

/** What the worker is doing for a dream. */
export interface DreamWorking {
  since: string;
  activity: string | null;
}

/** What the page needs of the pipeline: the two calls a promotion makes. */
export type DreamPipeline = Pick<PipelineService, "create" | "start">;

export interface DreamerServiceOptions {
  home: FactoryHome;
  chat: FactoryChatService;
  pipeline: DreamPipeline;
}

export interface DreamView {
  dream: DreamMeta;
  /** Set while the worker is at it, so a page that was closed and opened again knows to watch. */
  working: DreamWorking | null;
  messages: DreamMessage[];
  /** What a promotion would send, for the person to look at and edit first. */
  draft: { title: string; idea: string };
}

export interface PromoteResult {
  dream: DreamMeta;
  item: string;
  project: string;
  /** False when this dream was already promoted and nothing new was made. */
  created: boolean;
  /** Set when the item was made but its Plan stage could not be started. The item is there and can be started from the pipeline. */
  start_error: string | null;
}

const MAX_IDEA = 20_000;

/** The captain's intent for the pipeline, from the brief. What the person did not confirm is labelled, so no later stage reads a guess as a fact. */
export function draftIdea(dream: DreamMeta): { title: string; idea: string } {
  const b = dream.brief;
  const label: Record<(typeof DREAM_TOPICS)[number], string> = { problem: "Problem", users: "Who it is for", outcome: "What success looks like", data: "Data it touches", where: "Where it runs", scale: "Scale", constraints: "Constraints" };
  const confirmed: string[] = [];
  const assumed: string[] = [];
  const open: string[] = [];
  for (const t of DREAM_TOPICS) {
    if (b[t] === "") open.push(`${label[t]}: not discussed`);
    else if (dream.coverage[t] === "assumed") assumed.push(`${label[t]}: ${b[t]}`);
    else confirmed.push(`${label[t]}: ${b[t]}`);
  }
  const parts = [b.summary !== "" ? b.summary : `Idea: ${dream.title}`];
  if (confirmed.length > 0) parts.push(`What the person said:\n${confirmed.map((l) => `- ${l}`).join("\n")}`);
  if (assumed.length > 0) parts.push(`Assumed, not confirmed (a default was proposed, check it):\n${assumed.map((l) => `- ${l}`).join("\n")}`);
  if (open.length > 0) parts.push(`Not discussed yet:\n${open.map((l) => `- ${l}`).join("\n")}`);
  if (b.open_questions.length > 0) parts.push(`Open questions:\n${b.open_questions.map((q) => `- ${q}`).join("\n")}`);
  const f = dream.feasibility;
  if (f) {
    const lines = [`Feasibility read (an opinion from a first conversation, not verified): ${f.verdict}`, ...f.reasons.map((r) => `- ${r}`)];
    if (f.risks.length > 0) lines.push("Risks:", ...f.risks.map((r) => `- ${r}`));
    if (f.next_checks.length > 0) lines.push("Find out first:", ...f.next_checks.map((r) => `- ${r}`));
    parts.push(lines.join("\n"));
  }
  return { title: dream.title === "New dream" ? "New idea" : dream.title.slice(0, 200), idea: parts.join("\n\n").slice(0, MAX_IDEA) };
}

/**
 * Dreamer: one chat conversation per dream, run by the user's own Claude Code as an agent that leads a guided discovery. It reuses the chat
 * engine, so the subscription and the caps work the same, and a turn goes on when the page is closed. The model proposes the brief and the checklist in a
 * `dream` block, which is checked here. Only a click in the page, through `promote`, ever creates a work item.
 */
export class DreamerService {
  private readonly starting = new Set<string>();
  /** The turns that are running. They belong to the server, so a closed tab or another page does not end them. */
  private readonly runs = new BackgroundRuns<DreamEvent>({
    merge: (prev, next) => (prev.type === "text" && next.type === "text" ? { type: "text", text: prev.text + next.text } : null),
    describe: (e) => (e.type === "tool" ? (e.status === "running" ? e.name : null) : undefined),
  });

  constructor(private readonly opts: DreamerServiceOptions) {}

  /** Whether a turn is running for the dream, or about to. */
  private busy(id: string): boolean {
    return this.starting.has(id) || this.runs.has(id);
  }

  /** What the worker is doing for a dream, or null when it is idle. */
  working(id: string): DreamWorking | null {
    const info = this.runs.info(id);
    return info ? { since: new Date(info.startedAt).toISOString(), activity: info.activity } : null;
  }

  /** The dreams that are working now, by id. */
  workingNow(): Record<string, DreamWorking> {
    const out: Record<string, DreamWorking> = {};
    for (const id of this.runs.ids()) {
      const w = this.working(id);
      if (w) out[id] = w;
    }
    return out;
  }

  /** Watches the turn that is running for a dream, from its first event. Null when the dream is idle. */
  watch(id: string): Subscription<DreamEvent> | null {
    return this.runs.subscribe(id);
  }

  /** Ends the turn that is running for a dream, and the process behind it. Returns whether there was one. */
  stop(id: string): boolean {
    return this.runs.abort(id);
  }

  /** Ends every turn. For shutdown: a process must not outlive the server that was paying attention to it. */
  stopAll(): void {
    this.runs.abortAll();
  }

  /** A new dream with its canned opening. No model is called. */
  async create(): Promise<DreamView> {
    const { home } = this.opts;
    await seedDreamerPrompt(home);
    const conversation = await createConversation(home, { prompt: "New dream", project: null, tools: "none", kind: "dreamer" });
    try {
      await appendMessage(home, conversation.id, { role: "assistant", text: OPENING_MESSAGE, at: new Date().toISOString() });
      const dream = await createDreamRecord(home, conversation.id);
      return this.view(dream);
    } catch (err) {
      await deleteConversation(home, conversation.id).catch(() => undefined);
      throw err;
    }
  }

  list(): Promise<DreamMeta[]> {
    return listDreams(this.opts.home);
  }

  async get(id: string): Promise<DreamView> {
    return this.view(await getDream(this.opts.home, id));
  }

  private async view(dream: DreamMeta): Promise<DreamView> {
    return { dream, working: this.working(dream.id), messages: await this.messages(dream), draft: draftIdea(dream) };
  }

  private async messages(dream: DreamMeta): Promise<DreamMessage[]> {
    const stored = await readMessages(this.opts.home, dream.conversation).catch(() => []);
    return stored.map((m, i) => {
      if (m.role === "user") return { role: m.role, text: withoutState(m.text), at: m.at };
      const parsed = parseDream(m.text);
      return { role: m.role, text: parsed.text, at: m.at, ...(i === stored.length - 1 ? { ask: parsed.ask } : {}) };
    });
  }

  async remove(id: string): Promise<void> {
    const dream = await getDream(this.opts.home, id);
    if (this.busy(id)) throw new FactoryError("chat-busy", "This dream is still answering");
    await deleteConversation(this.opts.home, dream.conversation).catch(() => undefined);
    await deleteDreamRecord(this.opts.home, id);
  }

  /** The person edits the brief. It is what the worker sees from the next turn on. */
  async saveBrief(id: string, brief: unknown): Promise<DreamView> {
    const dream = await getDream(this.opts.home, id);
    if (this.busy(id)) throw new FactoryError("chat-busy", "This dream is still answering");
    const parsed = DreamBriefSchema.safeParse(brief);
    if (!parsed.success) throw new FactoryError("dream-invalid", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "));
    const next = { ...dream, brief: parsed.data, title: parsed.data.title !== "" ? parsed.data.title : dream.title, updated_at: new Date().toISOString() };
    await saveDream(this.opts.home, next);
    return this.view(next);
  }

  private async worker(): Promise<ChatWorkerSpec> {
    const { home } = this.opts;
    const cwd = dreamerCwd(home);
    await mkdir(cwd, { recursive: true });
    const tools = [...DREAMER_TOOLS];
    return { kind: "dreamer", agent: DREAMER_AGENT, agentsJson: await dreamerAgentsJson(home), cwd, tools, allowedTools: tools, skipInstructions: true };
  }

  /**
   * One turn of the conversation. Everything that can be refused is refused here, so the caller can answer with a status before it streams.
   * What the worker ends with is parsed after the last word: the question as one `ask` event, then the dream's new state as one `dream` event.
   */
  async turn(id: string, input: DreamTurnInput): Promise<DreamRun> {
    const { home, chat } = this.opts;
    const dream = await getDream(home, id);
    if (this.busy(id)) throw new FactoryError("chat-busy", "This dream is still answering");
    const text = input.prompt.trim();
    if (text === "") throw new FactoryError("chat-invalid", "Type something to answer");
    this.starting.add(id);
    let run: ChatRun | undefined;
    try {
      const stored = await readMessages(home, dream.conversation).catch(() => []);
      const last = stored[stored.length - 1];
      const interrupted = stored.length > 1 && last?.role === "assistant" && parseDream(last.text).update === null;
      run = await chat.send({ conversation: dream.conversation, prompt: `${text}\n\n${stateBlock(dream, interrupted)}`, worker: await this.worker() });
    } catch (err) {
      run?.abort();
      this.starting.delete(id);
      throw err;
    }
    // From here the turn belongs to the server: it is read in the background whether or not anyone watches.
    this.runs.start(id, this.events(dream, text, run), run.abort);
    const events = this.runs.subscribe(id) as Subscription<DreamEvent>;
    return { dream, abort: run.abort, events, close: events.close };
  }

  private async *events(dream: DreamMeta, said: string, run: ChatRun): AsyncGenerator<DreamEvent> {
    const { home } = this.opts;
    let text = "";
    let failed = false;
    let next: DreamMeta = { ...dream, updated_at: new Date().toISOString() };
    let ask = null;
    let problem: string | null = null;
    try {
      try {
        for await (const e of run.events) {
          if (e.type === "text") text += e.text;
          if (e.type === "error") failed = true;
          yield e;
        }
      } finally {
        // Runs also when the caller stops reading (a closed tab), so the state always follows the words the chat store kept.
        // A failed turn keeps the state it had. The words are kept by the chat store, and the person answers again.
        if (!failed) {
          const parsed = parseDream(text);
          const applied = applyDream(dream, parsed);
          ask = applied.ask;
          problem = [parsed.problem, ...applied.notes].filter((s) => s !== null && s !== "").join(". ") || null;
          next = { ...applied.dream, updated_at: next.updated_at };
          // The first thing said names the dream until the worker gives it a title.
          if (next.title === "New dream") next.title = deriveTitle(said);
        }
        // The busy guard keeps a delete, a brief edit and a promotion out while a turn runs, so this write cannot undo any of them.
        await saveDream(home, next).catch(() => undefined);
      }
    } finally {
      this.starting.delete(dream.id);
    }
    if (ask) yield { type: "ask", ask };
    yield { type: "dream", dream: next, problem };
  }

  /**
   * Brings the idea to the pipeline as a work item in a project the person chose, with the text they confirmed. It is idempotent: a dream
   * that was promoted answers with its item and makes nothing new. Starting the Plan stage is a choice the person makes in the dialog.
   */
  async promote(id: string, input: PromoteInput): Promise<PromoteResult> {
    const { home, pipeline } = this.opts;
    const dream = await getDream(home, id);
    if (dream.promoted) return { dream, item: dream.promoted.item, project: dream.promoted.project, created: false, start_error: null };
    if (this.busy(id)) throw new FactoryError("chat-busy", "This dream is still answering");
    const parsed = PromoteSchema.safeParse(input);
    if (!parsed.success) throw new FactoryError("dream-invalid", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "));
    const { project, title, idea, skills, start } = parsed.data;
    this.starting.add(id);
    try {
      const view = await pipeline.create({ project, title, idea, ...(skills.length > 0 ? { skills: [...new Set(skills)] } : {}) });
      const promoted = { ...dream, promoted: { item: view.item.id, project, at: new Date().toISOString() }, updated_at: new Date().toISOString() };
      await saveDream(home, promoted);
      let startError: string | null = null;
      if (start) {
        try {
          await pipeline.start(view.item.id);
        } catch (err) {
          startError = err instanceof Error ? err.message : "The plan could not be started";
        }
      }
      return { dream: promoted, item: view.item.id, project, created: true, start_error: startError };
    } finally {
      this.starting.delete(id);
    }
  }
}
