import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { ScreenDialog } from "../claude/screen";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { parseTaskId } from "../pipeline/types";
import { readSettings, updateMissionsSettings } from "../settings";
import type { InboxReceipts } from "./firstmate/inbox";
import type { FirstMatePrimary, PrimaryState } from "./firstmate/primary";
import type { FirstmateScripts } from "./firstmate/scripts";
import type { PrimaryKeeper } from "./keeper";
import type { MissionRunner, PreflightCheck } from "./types";

/** A note the person left for the first mate, and what has become of it. */
export interface FirstMateMessage {
  id: string;
  at: string;
  /** The person's own words. */
  text: string;
  /** Waiting for the first mate to read it, read, or answered. */
  state: "waiting" | "read" | "replied";
  /** The first mate's reply, in its own words, read on demand and never kept. */
  reply: string | null;
}

/** Something a worker is waiting on, as firstmate reads its status log. */
export interface FirstMateQuestion {
  task: string;
  /** The factory item the task belongs to, when it belongs to one. */
  item: string | null;
  kind: string;
  key: string;
  /** What the worker is waiting for: needs-decision or blocked. */
  verb: string;
  /** The worker's own words, shown as text and never kept. */
  summary: string;
}

export interface FirstMateView {
  /** What the settings say supervises the crew. */
  supervision: "factory" | "first-mate";
  /** The first mate's own state. Always "off" while the factory supervises. */
  state: PrimaryState;
  /** A Claude Code question the first mate is stopped at, such as trusting its folder. Only a person can answer it. */
  dialog: ScreenDialog | null;
  /** The keeper's last trouble starting it, in words. */
  problem: string | null;
  messages: FirstMateMessage[];
  questions: FirstMateQuestion[];
  /** Why it cannot be turned on, in words, when it cannot. */
  blockers: string[];
}

export interface FirstMateDeps {
  home: FactoryHome;
  primary: Pick<FirstMatePrimary, "status" | "answerScreen">;
  scripts: Pick<FirstmateScripts, "inboxNote" | "inboxReceipts">;
  keeper: Pick<PrimaryKeeper, "status" | "wake" | "tick">;
  runner: Pick<MissionRunner, "snapshot" | "preflight"> & {
    /** What a first mate needs, which the preflight lists only once it is turned on. */
    firstMateChecks?(): Promise<PreflightCheck[]>;
  };
  /** For tests. */
  newId?: () => string;
  now?: () => Date;
  /** How long a snapshot is reused, so a screen that polls does not run the script each time. */
  snapshotTtlMs?: number;
}

const MAX_TEXT = 2000;
const MAX_SUMMARY = 400;
const MAX_MESSAGES = 50;
/** What stops a first mate from being turned on. Checks outside these are about workers and do not matter to it. */
const BLOCKING = /^(?:first-mate|claude)/;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}...` : text);

interface Stored {
  id: string;
  at: string;
  text: string;
}

/**
 * The factory's side of working with the first mate: whether it is on, what it is doing, what the person has told it and what it said back,
 * and what the workers are waiting on. The first mate never answers a worker on its own. Every answer goes through the factory's cards.
 */
export class FirstMateService {
  private snapshot: { at: number; questions: FirstMateQuestion[] } | null = null;

  constructor(private readonly deps: FirstMateDeps) {}

  private get file(): string {
    return this.deps.home.resolve(".local", "first-mate", "messages.jsonl");
  }

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  /** Why a first mate cannot be turned on yet, in the preflight's words. */
  private async blockers(): Promise<string[]> {
    try {
      // The preflight lists the first mate's own checks only once it is on, so they are asked for too, and an id is listed once.
      const all = [...(await this.deps.runner.preflight()), ...((await this.deps.runner.firstMateChecks?.()) ?? [])];
      const byId = new Map(all.map((c) => [c.id, c]));
      return [...byId.values()].filter((c) => c.required && !c.ok && BLOCKING.test(c.id)).map((c) => c.detail);
    } catch {
      return [];
    }
  }

  private async stored(): Promise<Stored[]> {
    const text = await readFile(this.file, "utf8").catch(() => "");
    const out: Stored[] = [];
    for (const line of text.split("\n").slice(-MAX_MESSAGES - 1)) {
      try {
        const parsed = JSON.parse(line) as Partial<Stored>;
        if (typeof parsed.id === "string" && typeof parsed.at === "string" && typeof parsed.text === "string") out.push({ id: parsed.id, at: parsed.at, text: parsed.text });
      } catch {
        // not a record
      }
    }
    return out.slice(-MAX_MESSAGES);
  }

  private async questions(): Promise<FirstMateQuestion[]> {
    const ttl = this.deps.snapshotTtlMs ?? 5000;
    if (this.snapshot && Date.now() - this.snapshot.at < ttl) return this.snapshot.questions;
    let questions: FirstMateQuestion[] = [];
    try {
      const snapshot = await this.deps.runner.snapshot();
      questions = snapshot.tasks.flatMap((t) =>
        (t.hints?.open_decisions ?? []).map((d) => ({
          task: t.id,
          item: parseTaskId(t.id)?.itemId ?? null,
          kind: t.kind,
          key: d.key,
          verb: d.verb,
          summary: clip((d.summary ?? "").replace(/\s+/g, " ").trim(), MAX_SUMMARY),
        })),
      );
    } catch {
      // The fleet cannot be read right now. Looking again is how it comes back, and an error here would hide the rest.
    }
    this.snapshot = { at: Date.now(), questions };
    return questions;
  }

  private ids(list: unknown[]): Set<string> {
    const out = new Set<string>();
    for (const entry of list) {
      if (typeof entry === "string") out.add(entry);
      else if (typeof entry === "object" && entry !== null && typeof (entry as { id?: unknown }).id === "string") out.add((entry as { id: string }).id);
    }
    return out;
  }

  private async receipts(): Promise<InboxReceipts | null> {
    try {
      return await this.deps.scripts.inboxReceipts();
    } catch {
      return null;
    }
  }

  async view(): Promise<FirstMateView> {
    const settings = await readSettings(this.deps.home);
    const supervision = settings.missions.supervision;
    const blockers = await this.blockers();
    if (supervision !== "first-mate") {
      return { supervision, state: "off", dialog: null, problem: null, messages: await this.messages(null), questions: [], blockers };
    }
    const [status, receipts, questions] = await Promise.all([this.deps.primary.status(), this.receipts(), this.questions()]);
    return {
      supervision,
      state: status.state,
      dialog: status.dialog,
      problem: this.deps.keeper.status().lastError,
      messages: await this.messages(receipts),
      questions,
      blockers,
    };
  }

  private async messages(receipts: InboxReceipts | null): Promise<FirstMateMessage[]> {
    const replies = new Map((receipts?.replies ?? []).map((r) => [r.id, r.body]));
    const handled = this.ids(receipts?.handled ?? []);
    return (await this.stored()).map((m) => {
      const reply = replies.get(m.id) ?? null;
      return { id: m.id, at: m.at, text: m.text, reply, state: reply !== null ? "replied" : handled.has(m.id) ? "read" : "waiting" };
    });
  }

  /** Leaves the first mate a note, and asks for it to be up to read it. Only while a first mate is what supervises the crew. */
  async send(text: string): Promise<FirstMateMessage> {
    const body = text.replace(/\r/g, "").trim();
    if (body === "") throw new FactoryError("pipeline-invalid", "A message to the first mate cannot be empty");
    if (body.length > MAX_TEXT) throw new FactoryError("pipeline-invalid", `A message to the first mate can be at most ${MAX_TEXT} characters`);
    const supervision = (await readSettings(this.deps.home)).missions.supervision;
    if (supervision !== "first-mate") throw new FactoryError("pipeline-invalid", "The first mate is not turned on, so there is no one to leave a message for");
    const requestId = `fa-${Date.now().toString(36)}-${(this.deps.newId ?? (() => randomBytes(4).toString("hex")))()}`;
    const note = await this.deps.scripts.inboxNote(requestId, body);
    const at = this.now().toISOString();
    await mkdir(path.dirname(this.file), { recursive: true });
    await appendFile(this.file, `${JSON.stringify({ id: note.id, at, text: body })}\n`);
    // It has to be running to read the note, and with no work in flight it would not otherwise be.
    void this.deps.keeper.wake();
    return { id: note.id, at, text: body, state: "waiting", reply: null };
  }

  /**
   * Turns the first mate on. It runs an AI with shell access under the person's own account, so this needs the acknowledgement,
   * and it is never done by the settings screen.
   */
  async enable(acknowledge: boolean): Promise<FirstMateView> {
    if (!acknowledge) throw new FactoryError("missions-not-confirmed", "The first mate runs an AI with shell access, so it is turned on by acknowledging the warning");
    const blockers = await this.blockers();
    if (blockers.length > 0) throw new FactoryError("missions-unavailable", `The first mate cannot be turned on: ${blockers.join("; ")}`);
    await updateMissionsSettings(this.deps.home, { supervision: "first-mate" });
    await this.deps.keeper.tick();
    return this.view();
  }

  /** Goes back to the factory supervising, which stops a first mate that is running. */
  async disable(): Promise<FirstMateView> {
    await updateMissionsSettings(this.deps.home, { supervision: "factory" });
    await this.deps.keeper.tick();
    return this.view();
  }

  /** Chooses an option of the dialog the first mate is stopped at, with the checks every dialog answer has. */
  async answerScreen(dialogId: string, option: string): Promise<void> {
    await this.deps.primary.answerScreen(dialogId, option);
    this.snapshot = null;
  }
}
