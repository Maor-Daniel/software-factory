import type { FirstmateScripts } from "./firstmate/scripts";
import { FirstMateLog } from "./first-mate-log";
import type { FactoryHome } from "../home";
import type { PrimaryKeeper } from "./keeper";

/** Why a finished worker should go: its scout's plan is saved, or its pull request is merged. */
export type TidyReason = "plan-saved" | "merged";

/** "asked" is a new note. "already" is one that was left before. "off" is a factory that supervises itself, so there is no one to ask. */
export type TidyOutcome = "asked" | "already" | "off";

export interface HousekeepingDeps {
  home: FactoryHome;
  scripts: Pick<FirstmateScripts, "inboxNote">;
  keeper: Pick<PrimaryKeeper, "wake">;
  /** Whether a first mate supervises the crew right now. Read on every call, so turning it off at once stops the asking. */
  enabled(): Promise<boolean>;
  now?: () => Date;
}

/** The note for a task. A first mate does housekeeping only when a note asks, so each reason is spelled out. */
export function tidyNote(task: string, reason: TidyReason): string {
  return reason === "plan-saved"
    ? `Scout ${task} has finished and the web app has saved its plan. Attest its decision inventory as empty and tear it down.`
    : `The pull request of ${task} is merged. Tear down the finished worker ${task}.`;
}

/** The note's request id. firstmate answers a repeat of one with "replay" and leaves nothing new, so asking twice is harmless. */
export const tidyRequestId = (task: string, reason: TidyReason): string => `hk-${reason}-${task}`;

/**
 * Asks the first mate to tear down what has finished. Left to itself it only reports a finished worker, so the web app says so in a note.
 * What it asks is housekeeping: it never answers a worker, and a worker that is still working is never named.
 */
export class Housekeeper {
  private readonly log: FirstMateLog;
  private readonly asked = new Set<string>();

  constructor(private readonly deps: HousekeepingDeps) {
    this.log = new FirstMateLog(deps.home);
  }

  async tidy(task: string, reason: TidyReason): Promise<TidyOutcome> {
    if (!(await this.deps.enabled())) return "off";
    const requestId = tidyRequestId(task, reason);
    if (this.asked.has(requestId)) return "already";
    const text = tidyNote(task, reason);
    const note = await this.deps.scripts.inboxNote(requestId, text);
    this.asked.add(requestId);
    if (note.outcome === "replay") return "already";
    await this.log.append({ id: note.id, at: (this.deps.now ?? (() => new Date()))().toISOString(), text, by: "factory" });
    // It has to be running to read the note, and the work may have just ended.
    void this.deps.keeper.wake();
    return "asked";
  }
}
