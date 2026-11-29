import { stat } from "node:fs/promises";
import type { ChatRun, FactoryChatService } from "../chat/service";
import { deleteConversation, readMessages } from "../chat/store";
import type { ChatWorkerSpec } from "../chat/types";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import type { SkillsContext } from "../skills";
import { agentsJson, seedAgentPrompt } from "./agent";
import { parseAsk } from "./ask";
import { hookSettings, writeConfineScript } from "./confine";
import { scanDeck, versionsOf } from "./scan";
import { deckSkillDir, skillHealth } from "./skill";
import { createDeck, deckDir, deleteDeck, getDeck, listDecks, saveDeck } from "./store";
import { DECK_SKILL, type DeckMessage, type DeckMeta, type DeckState, type Gate, type NewDeckInput, type PresentationEvent, WORKER_AGENT } from "./types";

export interface DeckTurnInput {
  /** What the person typed. The first turn may leave it empty, because the form already said everything. */
  prompt?: string;
  /** The person approved a gate. It is recorded, and the worker is told. */
  approve?: Gate;
  /** The person asked for changes at a gate instead of approving it. `prompt` says which. */
  changes?: Gate;
}

export interface DeckRun {
  deck: DeckMeta;
  events: AsyncGenerator<PresentationEvent>;
  abort: () => void;
}

export interface PresentationServiceOptions {
  home: FactoryHome;
  chat: FactoryChatService;
  skills: SkillsContext;
}

const LANGUAGE_NAME = { he: "Hebrew", en: "English" } as const;
const GATE_NAME: Record<Gate, string> = { brand: "the brand book", template: "the template" };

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
    `Deck language: ${LANGUAGE_NAME[deck.language]}`,
    "The project folder is the current folder.",
  ];
  return note.trim() === "" ? lines.join("\n") : `${lines.join("\n")}\n\n${note.trim()}`;
}

function answerPrompt(input: DeckTurnInput): string {
  const text = (input.prompt ?? "").trim();
  if (input.approve) return text === "" ? `Approved: ${GATE_NAME[input.approve]}. Go on.` : `Approved: ${GATE_NAME[input.approve]}. ${text}`;
  if (input.changes) return `Changes needed to ${GATE_NAME[input.changes]}: ${text}`;
  return text;
}

/**
 * The presentation worker: one chat conversation per deck, run by the user's own Claude Code as an agent that follows the user's
 * `mantis-client-deck` skill. It reuses the chat engine, so the subscription, the slot limit and the stop-on-close all work the same.
 */
export class PresentationService {
  private readonly starting = new Set<string>();

  constructor(private readonly opts: PresentationServiceOptions) {}

  async create(input: NewDeckInput): Promise<DeckMeta> {
    await this.requireSkill();
    await seedAgentPrompt(this.opts.home);
    return createDeck(this.opts.home, input);
  }

  list(): Promise<DeckMeta[]> {
    return listDecks(this.opts.home);
  }

  async state(deck: DeckMeta): Promise<DeckState> {
    const files = await scanDeck(deckDir(this.opts.home, deck.slug));
    const stage = deck.conversation === null ? "company" : !deck.brand_approved ? "brand" : !deck.template_approved ? "template" : "content";
    return { stage, files, versions: versionsOf(files) };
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

  async remove(id: string): Promise<void> {
    const deck = await getDeck(this.opts.home, id);
    if (this.starting.has(id)) throw new FactoryError("chat-busy", "This presentation is still working");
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
    if (this.starting.has(id)) throw new FactoryError("chat-busy", "This presentation is still working");
    this.starting.add(id);
    let run: ChatRun | undefined;
    try {
      await this.requireSkill();
      const first = deck.conversation === null;
      if ((input.approve || input.changes) && first) throw new FactoryError("presentation-invalid", "There is nothing to approve yet");
      if (input.approve === "template" && !deck.brand_approved) throw new FactoryError("presentation-invalid", "Approve the brand book before the template");
      const text = answerPrompt(input);
      if (!first && text === "") throw new FactoryError("chat-invalid", "Type something to answer");
      if (input.changes && (input.prompt ?? "").trim() === "") throw new FactoryError("chat-invalid", "Say what should change");

      const worker = await this.worker(deck);
      run = await chat.send({
        ...(first ? { prompt: openingPrompt(deck, text), skill: DECK_SKILL } : { conversation: deck.conversation as string, prompt: text }),
        worker,
      });
      deck = {
        ...deck,
        conversation: run.conversation.id,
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
    return { deck, abort: run.abort, events: this.events(deck, run) };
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
    yield { type: "deck", deck, state: await this.state(deck) };
  }
}
