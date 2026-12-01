import type { ChatRun, FactoryChatService } from "../chat/service";
import { deleteConversation, readMessages } from "../chat/store";
import type { ChatWorkerSpec } from "../chat/types";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import type { Run } from "../run-command";
import type { SkillsContext } from "../skills";
import { agentsJson, seedAgentPrompt } from "./agent";
import { parseAsk } from "./ask";
import { type BrandResult, type BrandSelection, type BrandState, applyBrandSelection, readBrand } from "./brand";
import { hookSettings, writeConfineScript } from "./confine";
import { DOCUMENTS_NOTE, type DocumentCandidate, type StageResult, candidatesFor, stageDocuments, stagedIsStale } from "./documents";
import { PLAN_EDITED_NOTE, type PlanState, readPlan, savePlanEdits } from "./plan";
import { scanDeck, versionsOf } from "./scan";
import { deckSkillDir, skillHealth } from "./skill";
import { BackgroundRuns, type Subscription } from "../runs";
import { createDeck, deckDir, deleteDeck, getDeck, listDecks, saveDeck } from "./store";
import { DECK_SKILL, type DeckMessage, type DeckMeta, type DeckState, type DeckWorking, type DocumentPick, type Gate, type NewDeckInput, type PresentationEvent, WORKER_AGENT } from "./types";

export interface DeckTurnInput {
  /** What the person typed. The first turn may leave it empty, because the form already said everything. */
  prompt?: string;
  /** The person approved a gate. It is recorded, and the worker is told. */
  approve?: Gate;
  /** The person asked for changes at a gate instead of approving it. `prompt` says which. */
  changes?: Gate;
}

/**
 * A turn that is running in the background. `events` is a view of it: leaving it (`close`) does not stop the turn, only `abort` does.
 */
export interface DeckRun {
  deck: DeckMeta;
  events: Subscription<PresentationEvent>;
  /** Ends the turn, and the process behind it. */
  abort: () => void;
  /** Stops watching. The turn goes on. */
  close: () => void;
}

/** A turn that nobody is watching must still end: this is the most it may take. */
export const TURN_CEILING_MS = 60 * 60_000;

export interface PresentationServiceOptions {
  home: FactoryHome;
  chat: FactoryChatService;
  skills: SkillsContext;
  /** Runs the skill's scripts. Tests put a fake here. */
  run?: Run;
}

const LANGUAGE_NAME = { he: "Hebrew", en: "English" } as const;
const GATE_NAME: Record<Gate, string> = { brand: "the brand book", template: "the template", plan: "the slide plan" };

/** The tools of the worker. Writing is confined to the deck folder by the hook, and Bash to the scripts the skill names. */
function toolsFor(skillDir: string): { tools: string[]; allowed: string[] } {
  return {
    tools: ["Read", "Glob", "Grep", "Write", "Edit", "WebFetch", "Bash"],
    allowed: ["Read", "Glob", "Grep", "Write", "Edit", "WebFetch", "Bash(python3 -I *)", "Bash(node *)", "Bash(sh */verify/run_all.sh *)", `Bash(${skillDir}/scripts/*)`, `Bash(${skillDir}/verify/*)`, "Bash(sources/build_deck.py *)", "Bash(./sources/build_deck.py *)"],
  };
}

/** The first message: everything the form collected, so the worker never has to ask for it again. */
export function openingPrompt(deck: DeckMeta, note: string): string {
  const lines = [
    "New deck.",
    `Company: ${deck.company}`,
    `Website: ${deck.website === "" ? "not known yet" : deck.website}`,
    ...(deck.meeting === "" ? [] : [`Meeting: ${deck.meeting}`]),
    ...(deck.date === "" ? [] : [`Date: ${deck.date}`]),
    ...(deck.topic === undefined || deck.topic === "" ? [] : [`Topic: ${deck.topic}`]),
    `Deck language: ${LANGUAGE_NAME[deck.language]}`,
    "The project folder is the current folder.",
  ];
  return note.trim() === "" ? lines.join("\n") : `${lines.join("\n")}\n\n${note.trim()}`;
}

/** Said once, in the first turn after the person edited the brand themselves, so the worker reads their choices instead of writing over them. */
export const BRAND_EDITED_NOTE = "Note: the person changed the brand in the factory since your last message (brand.json and brand-book.json, and the brand book page was made again). Read them again before you go on, and keep their choices.";

function answerPrompt(input: DeckTurnInput): string {
  const text = (input.prompt ?? "").trim();
  if (input.approve) return text === "" ? `Approved: ${GATE_NAME[input.approve]}. Go on.` : `Approved: ${GATE_NAME[input.approve]}. ${text}`;
  if (input.changes) return `Changes needed to ${GATE_NAME[input.changes]}: ${text}`;
  return text;
}

/**
 * The presentation worker: one chat conversation per deck, run by the user's own Claude Code as an agent that follows the user's
 * `mantis-client-deck` skill. It reuses the chat engine, so the subscription and the caps work the same, and a turn goes on when the page is closed.
 */
export class PresentationService {
  private readonly starting = new Set<string>();
  /** The turns that are running. They belong to the server, so a closed tab or another page does not end them. */
  private readonly runs = new BackgroundRuns<PresentationEvent>({
    merge: (prev, next) => (prev.type === "text" && next.type === "text" ? { type: "text", text: prev.text + next.text } : null),
    describe: (e) => (e.type === "tool" ? (e.status === "running" ? e.name : null) : undefined),
  });

  constructor(private readonly opts: PresentationServiceOptions) {}

  async create(input: NewDeckInput): Promise<DeckMeta> {
    await this.requireSkill();
    await seedAgentPrompt(this.opts.home);
    return createDeck(this.opts.home, input);
  }

  list(): Promise<DeckMeta[]> {
    return listDecks(this.opts.home);
  }

  /** Whether a turn is running for the deck, or about to. */
  private busy(id: string): boolean {
    return this.starting.has(id) || this.runs.has(id);
  }

  /** What the worker is doing for a deck, or null when it is idle. */
  working(id: string): DeckWorking | null {
    const info = this.runs.info(id);
    return info ? { since: new Date(info.startedAt).toISOString(), activity: info.activity } : null;
  }

  /** The decks that are working now, by id. */
  workingNow(): Record<string, DeckWorking> {
    const out: Record<string, DeckWorking> = {};
    for (const id of this.runs.ids()) {
      const w = this.working(id);
      if (w) out[id] = w;
    }
    return out;
  }

  async state(deck: DeckMeta, working: DeckWorking | null = this.working(deck.id)): Promise<DeckState> {
    const files = await scanDeck(deckDir(this.opts.home, deck.slug));
    // The plan is a step only when the worker has written one, so a deck made before plans existed never moves back.
    const stage: DeckState["stage"] =
      deck.conversation === null ? "company" : !deck.brand_approved ? "brand" : !deck.template_approved ? "template" : deck.plan_approved === false && (await readPlan(deckDir(this.opts.home, deck.slug))).plan !== null ? "plan" : "content";
    return { stage, files, versions: versionsOf(files), working };
  }

  /** Watches the turn that is running for a deck, from its first event. Null when the deck is idle. */
  watch(id: string): Subscription<PresentationEvent> | null {
    return this.runs.subscribe(id);
  }

  /** Ends the turn that is running for a deck, and the process behind it. Returns whether there was one. */
  stop(id: string): boolean {
    return this.runs.abort(id);
  }

  /** Ends every turn. For shutdown: a process must not outlive the server that was paying attention to it. */
  stopAll(): void {
    this.runs.abortAll();
  }

  async get(id: string): Promise<{ deck: DeckMeta; state: DeckState; messages: DeckMessage[] }> {
    const deck = await getDeck(this.opts.home, id);
    return { deck, state: await this.state(deck), messages: await this.messages(deck) };
  }

  private async messages(deck: DeckMeta): Promise<DeckMessage[]> {
    if (deck.conversation === null) return [];
    const stored = await readMessages(this.opts.home, deck.conversation).catch(() => []);
    return stored.map((m, i) => {
      if (m.role === "user") return { role: m.role, text: m.text, at: m.at };
      const parsed = parseAsk(m.text);
      const open = i === stored.length - 1;
      return { role: m.role, text: parsed.text, at: m.at, ...(open ? { ask: parsed.ask } : {}) };
    });
  }

  /** The slide plan the worker wrote, as far as it can be used. */
  async plan(id: string): Promise<PlanState & { approved: boolean }> {
    const deck = await getDeck(this.opts.home, id);
    return { ...(await readPlan(deckDir(this.opts.home, deck.slug))), approved: deck.plan_approved === true };
  }

  /** The person's changes to the plan: the order of the slides, and which are in. The worker is told on its next turn. */
  async savePlan(id: string, edits: unknown): Promise<{ deck: DeckMeta; state: DeckState } & PlanState> {
    const { home } = this.opts;
    let deck = await getDeck(home, id);
    if (this.busy(id)) throw new FactoryError("chat-busy", "This presentation is still working");
    if (deck.plan_approved === true) throw new FactoryError("presentation-blocked", "The plan is approved. Ask for changes instead, so the worker rebuilds what depends on it");
    this.starting.add(id);
    try {
      const plan = await savePlanEdits(deckDir(home, deck.slug), edits);
      deck = { ...deck, plan_edited: true, updated_at: new Date().toISOString() };
      await saveDeck(home, deck);
      return { plan, problem: null, deck, state: await this.state(deck) };
    } finally {
      this.starting.delete(id);
    }
  }

  /** The brand of a deck, for the editor. Null until the worker has made `brand.json`. */
  async brand(id: string): Promise<BrandState | null> {
    const deck = await getDeck(this.opts.home, id);
    return readBrand(deckDir(this.opts.home, deck.slug));
  }

  /**
   * The person's brand choices, applied. The deck counts as busy while this runs, so a turn cannot start in the middle and the worker never
   * writes into the files at the same moment. A template that was approved is only reset when the person said so.
   */
  async applyBrand(id: string, selection: BrandSelection): Promise<{ deck: DeckMeta; state: DeckState } & BrandResult> {
    const { home, skills } = this.opts;
    let deck = await getDeck(home, id);
    if (deck.conversation === null) throw new FactoryError("presentation-invalid", "The worker has not made the brand yet");
    if (this.busy(id)) throw new FactoryError("chat-busy", "This presentation is still working");
    if (deck.template_approved && selection.resetTemplate !== true) throw new FactoryError("presentation-blocked", "The template is approved. Changing the brand means the template is built again: confirm that first");
    this.starting.add(id);
    try {
      await this.requireSkill();
      const markEdited = async () => {
        deck = { ...deck, brand_edited: true, template_approved: false, updated_at: new Date().toISOString() };
        await saveDeck(home, deck);
      };
      let result: BrandResult;
      try {
        result = await applyBrandSelection({ dir: deckDir(home, deck.slug), skillDir: deckSkillDir(skills), language: deck.language, ...(this.opts.run ? { run: this.opts.run } : {}) }, selection);
      } catch (err) {
        if (!(err instanceof FactoryError && err.code === "presentation-invalid")) await markEdited();
        throw err;
      }
      await markEdited();
      return { ...result, deck, state: await this.state(deck) };
    } finally {
      this.starting.delete(id);
    }
  }

  /** The library's entries ranked for this deck's topic, or for what the person typed. Nothing is copied or changed. */
  async suggestDocuments(id: string, query = ""): Promise<{ candidates: DocumentCandidate[]; chosen: DocumentPick[] }> {
    const deck = await getDeck(this.opts.home, id);
    return { candidates: await candidatesFor(this.opts.home, deck, query), chosen: deck.documents ?? [] };
  }

  /**
   * The person's chosen documents, copied into the deck folder. Like a brand edit it counts as work on the deck: a turn cannot start in the
   * middle, and the worker is told once on its next turn. Choosing none is allowed, and takes every earlier copy away.
   */
  async saveDocuments(id: string, picks: DocumentPick[]): Promise<{ deck: DeckMeta; state: DeckState } & StageResult> {
    const { home } = this.opts;
    let deck = await getDeck(home, id);
    if (this.busy(id)) throw new FactoryError("chat-busy", "This presentation is still working");
    this.starting.add(id);
    try {
      const result = await stageDocuments(home, deck, picks);
      const kept = new Set(result.staged.map((s) => s.ref));
      // What is saved is what was copied: a choice that was refused is not kept, or the page would say a document is in when it is not.
      const copied = picks.filter((p) => kept.has(p.ref) && result.skipped.every((s) => !(s.ref === p.ref && s.path === (p.path ?? ""))));
      deck = { ...deck, documents: copied, documents_edited: true, updated_at: new Date().toISOString() };
      await saveDeck(home, deck);
      return { ...result, deck, state: await this.state(deck) };
    } finally {
      this.starting.delete(id);
    }
  }

  async remove(id: string): Promise<void> {
    const deck = await getDeck(this.opts.home, id);
    if (this.busy(id)) throw new FactoryError("chat-busy", "This presentation is still working");
    if (deck.conversation !== null) await deleteConversation(this.opts.home, deck.conversation).catch(() => undefined);
    await deleteDeck(this.opts.home, id);
  }

  private async requireSkill(): Promise<void> {
    const health = await skillHealth(this.opts.skills);
    if (!health.installed) throw new FactoryError("presentation-skill-missing", `The skill ${DECK_SKILL} is not installed on this machine, so the worker has nothing to follow`);
  }

  private async worker(deck: DeckMeta): Promise<ChatWorkerSpec> {
    const { home, skills } = this.opts;
    const cwd = deckDir(home, deck.slug);
    const skillDir = deckSkillDir(skills);
    const { tools, allowed } = toolsFor(skillDir);
    const script = await writeConfineScript(home);
    return { kind: "presentation", agent: WORKER_AGENT, agentsJson: await agentsJson(home), cwd, addDirs: [skillDir], tools, allowedTools: allowed, settingsJson: hookSettings(script, cwd, skillDir), skipInstructions: true };
  }

  /**
   * One turn of the conversation. Everything that can be refused is refused here, so the caller can answer with a status before it streams.
   * The question the worker ends with is parsed after the last word and sent as one `ask` event.
   */
  async turn(id: string, input: DeckTurnInput): Promise<DeckRun> {
    const { home, chat } = this.opts;
    let deck = await getDeck(home, id);
    if (this.busy(id)) throw new FactoryError("chat-busy", "This presentation is still working");
    this.starting.add(id);
    let run: ChatRun | undefined;
    try {
      await this.requireSkill();
      const first = deck.conversation === null;
      if ((input.approve || input.changes) && first) throw new FactoryError("presentation-invalid", "There is nothing to approve yet");
      if (input.approve === "template" && !deck.brand_approved) throw new FactoryError("presentation-invalid", "Approve the brand book before the template");
      if (input.approve === "plan") {
        if (!deck.template_approved) throw new FactoryError("presentation-invalid", "Approve the template before the plan");
        if ((await readPlan(deckDir(home, deck.slug))).plan === null) throw new FactoryError("presentation-invalid", "There is no plan to approve yet");
      }
      const answer = answerPrompt(input);
      if (!first && answer === "") throw new FactoryError("chat-invalid", "Type something to answer");
      // A chosen file that changed in the library is copied again first, so the worker never reads an old copy.
      const stale = !first && (deck.documents?.length ?? 0) > 0 && !deck.documents_edited && (await stagedIsStale(home, deck));
      if (stale) {
        const restaged = await stageDocuments(home, deck, deck.documents);
        const kept = new Set(restaged.staged.map((s) => s.ref));
        const dropped = (p: { ref: string; path?: string }) => !kept.has(p.ref) || restaged.skipped.some((s) => s.ref === p.ref && s.path === (p.path ?? ""));
        deck = { ...deck, documents: (deck.documents ?? []).filter((p) => !dropped(p)) };
      }
      const notes = [...(!first && deck.brand_edited ? [BRAND_EDITED_NOTE] : []), ...(deck.documents_edited || stale ? [DOCUMENTS_NOTE] : []), ...(!first && deck.plan_edited ? [PLAN_EDITED_NOTE] : [])];
      const text = notes.length === 0 ? answer : `${notes.join("\n\n")}\n\n${answer}`;
      if (input.changes && (input.prompt ?? "").trim() === "") throw new FactoryError("chat-invalid", "Say what should change");

      const worker = { ...(await this.worker(deck)), timeoutMs: TURN_CEILING_MS };
      run = await chat.send({
        ...(first ? { prompt: openingPrompt(deck, text), skill: DECK_SKILL } : { conversation: deck.conversation as string, prompt: text }),
        worker,
      });
      const planApproved = input.approve === "plan" ? true : input.approve === "template" && deck.plan_approved === undefined ? false : deck.plan_approved;
      deck = {
        ...deck,
        conversation: run.conversation.id,
        brand_edited: false,
        documents_edited: false,
        plan_edited: false,
        // A deck that was already past its template when plans came in has no flag, and so never has a plan step put in front of it.
        ...(planApproved === undefined ? {} : { plan_approved: planApproved }),
        brand_approved: deck.brand_approved || input.approve === "brand",
        template_approved: deck.template_approved || input.approve === "template",
        updated_at: new Date().toISOString(),
      };
      await saveDeck(home, deck);
    } catch (err) {
      run?.abort();
      this.starting.delete(id);
      throw err;
    }
    // From here the turn belongs to the server: it is read in the background whether or not anyone watches.
    this.runs.start(id, this.events(deck, run), run.abort);
    const events = this.runs.subscribe(id) as Subscription<PresentationEvent>;
    return { deck, abort: run.abort, events, close: events.close };
  }

  private async *events(deck: DeckMeta, run: ChatRun): AsyncGenerator<PresentationEvent> {
    let text = "";
    let failed = false;
    try {
      for await (const e of run.events) {
        if (e.type === "text") text += e.text;
        if (e.type === "error") failed = true;
        yield e;
      }
    } finally {
      this.starting.delete(deck.id);
      await saveDeck(this.opts.home, { ...deck, updated_at: new Date().toISOString() }).catch(() => undefined);
    }
    const parsed = failed ? null : parseAsk(text).ask;
    if (parsed) yield { type: "ask", ask: parsed };
    // The turn is over, but it is still registered until this ends: say so, or the state would claim it is working.
    yield { type: "deck", deck, state: await this.state(deck, null) };
  }
}
