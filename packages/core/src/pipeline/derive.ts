import { type LedgerRecord, extractPrUrl } from "../missions/firstmate/records";
import type { StagesConfig } from "../schemas";
import { applyEvent, checkEvent, isNoop } from "./engine";
import type { ItemState, StageEventInput, StageId } from "./types";

export type DeliveryMode = "no-mistakes" | "direct-pr" | "local-only";

/** Things the factory must do because of a transition. They are returned, never performed here. */
export type Effect =
  | { type: "save-plan"; task: string }
  | { type: "nudge-gate"; task: string }
  | { type: "pr-check"; task: string; pr: string }
  /** The PR is merged, so the worker that built it is finished and can be torn down. */
  | { type: "tidy"; task: string; reason: "merged" };

/** What a worker is waiting to be told. Held in memory only: it is verbatim worker text and must never reach an event, export or log. */
export interface PendingAsk {
  kind: "question" | "blocked";
  text: string;
  /** The ledger key the worker opened the decision with, passed back as the resolve key when answering. */
  key: string | null;
  /** Unix seconds of the ledger record. */
  at: number;
}

export type AskChange = { action: "set"; ask: PendingAsk } | { action: "clear" };

export interface Derived {
  events: StageEventInput[];
  effects: Effect[];
  /** Not an event: the service keeps it in memory next to the item. Null leaves what is held as it is. */
  ask: AskChange | null;
}

export const ASK_TEXT_LIMIT = 2048;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/** Worker text made safe to show: escape sequences and control characters removed, whitespace trimmed, at most 2 KB. */
export function cleanAskText(text: string | undefined): string {
  const clean = (text ?? "").replace(ANSI, "").replace(CONTROL, "").trim();
  return clean.length > ASK_TEXT_LIMIT ? `${clean.slice(0, ASK_TEXT_LIMIT)}...` : clean;
}

type Move = Omit<Extract<StageEventInput, { type: "stage.status" }>, "type">;

/** Simulates the item while one record is turned into events, so a record that implies several steps still produces a legal sequence. */
class Working {
  events: StageEventInput[] = [];
  constructor(
    private readonly config: StagesConfig,
    public state: ItemState,
  ) {}

  /** Returns true when the stage actually changed. Illegal and repeated moves are dropped, which makes replays harmless. */
  move(m: Move): boolean {
    const event: StageEventInput = { type: "stage.status", ...m };
    if (isNoop(this.state, event) || checkEvent(this.config, this.state, event) !== null) return false;
    this.events.push(event);
    this.state = applyEvent(this.config, this.state, event);
    return true;
  }

  status(stage: StageId) {
    return this.state.stages[stage]?.status ?? "pending";
  }

  /** Bring a stage to running if it has not started (covers a lost task.dispatched record). */
  start(stage: StageId, task: string, detail: string): void {
    const s = this.status(stage);
    if (s === "pending" || s === "awaiting-approval" || s === "failed") this.move({ stage, status: "running", task, detail });
  }

  finish(stage: StageId, task: string, detail: string): boolean {
    if (this.status(stage) === "done") return false;
    this.start(stage, task, detail);
    return this.move({ stage, status: "done", task, detail });
  }

  /** The earliest unfinished stage among the ones a build worker drives. */
  active(): StageId {
    for (const id of ["build", "gate", "pr_ci", "merge"] as const) if (this.status(id) !== "done") return id;
    return "merge";
  }
}

export interface DeriveContext {
  config: StagesConfig;
  mode: DeliveryMode;
}

/**
 * Turn one ledger record for an item's task into stage events and effects, following the mapping in docs/adapter-contracts.md 4.9.
 * Status lines are wake events, not current state, so every rule only moves a stage forward or flags it for a human.
 * Worker text is only ever inspected here; none of it ends up in an event.
 */
export function deriveFromLedger(ctx: DeriveContext, state: ItemState, role: "plan" | "build", rec: LedgerRecord): Derived {
  const w = new Working(ctx.config, state);
  const effects: Effect[] = [];
  let ask: AskChange | null = null;
  const task = rec.task;
  const askFrom = (kind: PendingAsk["kind"]): AskChange => ({
    action: "set",
    ask: { kind, text: cleanAskText(rec.event === "task.status" ? rec.text : undefined), key: rec.event === "task.status" ? (rec.key ?? null) : null, at: rec.ts },
  });

  if (role === "plan") {
    if (rec.event === "task.dispatched") {
      w.start("plan", task, "Scout is writing the plan");
    } else if (rec.event === "task.status") {
      switch (rec.state) {
        case "done":
          ask = { action: "clear" };
          if (w.finish("plan", task, "Plan written")) {
            effects.push({ type: "save-plan", task });
            w.move({ stage: "build", status: "awaiting-approval", detail: "Approve the plan to start building" });
          }
          break;
        case "needs-decision":
          w.move({ stage: "plan", status: "needs-human", task, detail: "Scout needs a decision" });
          ask = askFrom("question");
          break;
        case "blocked":
          w.move({ stage: "plan", status: "needs-human", task, detail: "Scout reports it is blocked" });
          ask = askFrom("blocked");
          break;
        case "failed":
          w.move({ stage: "plan", status: "failed", task, detail: "Scout reported a failure" });
          ask = { action: "clear" };
          break;
        case "working":
        case "paused":
        case "resolved":
          ask = { action: "clear" };
          if (w.status("plan") === "needs-human") w.move({ stage: "plan", status: "running", task, detail: "Scout is writing the plan" });
          else w.start("plan", task, "Scout is writing the plan");
          break;
        default: // A state this does not know, such as captain-held, which a first mate writes. It says nothing about whether the scout is working.
      }
    }
    return { events: w.events, effects, ask };
  }

  // ---- build worker: Build, Gate, PR and CI, Merge ----------------------------------------------------------------
  switch (rec.event) {
    case "task.dispatched":
      if (w.status("build") === "awaiting-approval" || w.status("build") === "pending") {
        w.move({ stage: "build", status: "running", task, detail: "Worker is building" });
      }
      break;

    case "task.status": {
      const gateKey = rec.key?.startsWith("nm-") ? rec.key : null;
      switch (rec.state) {
        case "needs-decision":
          if (gateKey) {
            w.finish("build", task, "Worker finished building");
            w.start("gate", task, "Running the no-mistakes gate");
            w.move({ stage: "gate", status: "needs-human", task, gate_key: gateKey, detail: "The review gate needs a decision" });
            ask = { action: "clear" }; // gate decisions have their own tab
          } else if (w.status(w.active()) !== "needs-human") {
            // A snapshot replay of the same decision has no key; it must not overwrite a stage that is already flagged.
            w.move({ stage: w.active(), status: "needs-human", task, detail: "Worker needs a decision" });
          }
          if (!gateKey) ask = askFrom("question");
          break;

        case "blocked":
          if (w.status(w.active()) !== "needs-human") {
            w.move({ stage: w.active(), status: "needs-human", task, detail: "Worker reports it is blocked" });
          }
          ask = askFrom("blocked");
          break;

        case "resolved":
          ask = { action: "clear" };
          if (gateKey || w.status("gate") === "needs-human") {
            w.move({ stage: "gate", status: "running", task, detail: "Gate decision recorded, the gate continues" });
          } else if (w.status(w.active()) === "needs-human") {
            w.move({ stage: w.active(), status: "running", task, detail: "Worker is continuing" });
          }
          break;

        case "failed":
          ask = { action: "clear" };
          w.move({ stage: w.active(), status: "failed", task, detail: "Worker reported a failure" });
          break;

        case "done": {
          ask = { action: "clear" };
          const pr = extractPrUrl(rec.text);
          if (pr) {
            // "done: PR <url> checks green" is the worker's handoff after the gate and CI went through.
            w.finish("build", task, "Worker finished building");
            w.finish("gate", task, ctx.mode === "no-mistakes" ? "Gate passed" : `Gate not used in ${ctx.mode} mode`);
            if (w.move({ stage: "pr_ci", status: "running", task, pr, detail: "PR opened, checks are green" })) {
              effects.push({ type: "pr-check", task, pr });
            }
          } else if (w.status("build") === "running" || w.status("build") === "needs-human") {
            w.move({ stage: "build", status: "done", task, detail: "Worker finished building" });
            if (ctx.mode === "no-mistakes") {
              if (w.move({ stage: "gate", status: "running", task, detail: "Running the no-mistakes gate" })) {
                effects.push({ type: "nudge-gate", task });
              }
            } else {
              w.finish("gate", task, `Gate not used in ${ctx.mode} mode`);
            }
          }
          break;
        }

        case "working":
        case "paused":
          ask = { action: "clear" };
          if (w.status(w.active()) === "needs-human") {
            w.move({ stage: w.active(), status: "running", task, detail: "Worker is continuing" });
          } else if (w.status("build") === "awaiting-approval" || w.status("build") === "pending") {
            w.move({ stage: "build", status: "running", task, detail: "Worker is building" });
          }
          break;
        default: // A state this does not know, such as captain-held, which a first mate writes. It says nothing about whether the worker is working.
      }
      break;
    }

    case "task.pr_ready":
      w.finish("build", task, "Worker finished building");
      w.finish("gate", task, ctx.mode === "no-mistakes" ? "Gate passed" : `Gate not used in ${ctx.mode} mode`);
      w.start("pr_ci", task, "PR opened");
      w.move({ stage: "pr_ci", status: "done", task, pr: rec.pr, detail: "PR is ready and checks are green" });
      w.move({ stage: "merge", status: "awaiting-approval", detail: "Approve to merge the PR" });
      break;

    case "task.merged":
      if (w.status("pr_ci") === "done" && w.status("merge") !== "done") {
        // Merged through the factory (approved, then fm-pr-merge) or by someone on GitHub; either way it is done.
        if (w.move({ stage: "merge", status: "done", task, pr: rec.pr ?? undefined, detail: "PR merged", external: w.status("merge") !== "running" })) {
          effects.push({ type: "tidy", task, reason: "merged" });
        }
      }
      break;

    default: // task.cleaned_up changes no stage
  }
  return { events: w.events, effects, ask };
}
