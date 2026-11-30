import type { Attention, GateContinuation, ItemSummary, LostWorker, StageId, StageStatus } from "@factory/core";
import { ApiError, subscribe } from "./api";

export const STAGE_TITLE: Record<StageId, string> = {
  brief: "Brief",
  plan: "Plan",
  build: "Build",
  gate: "Gate",
  pr_ci: "PR & CI",
  merge: "Merge",
};

export const STAGE_ORDER: StageId[] = ["brief", "plan", "build", "gate", "pr_ci", "merge"];

/** Brief is done the moment an item exists, so the board starts at Plan. */
export const BOARD_STAGES: StageId[] = ["plan", "build", "gate", "pr_ci", "merge"];

export const STATUS: Record<StageStatus, { text: string; cls: string }> = {
  pending: { text: "Not started", cls: "badge-ghost" },
  "awaiting-approval": { text: "Needs approval", cls: "badge-soft badge-warning" },
  running: { text: "Running", cls: "badge-soft badge-info" },
  "needs-human": { text: "Needs you", cls: "badge-soft badge-warning" },
  done: { text: "Done", cls: "badge-soft badge-success" },
  failed: { text: "Failed", cls: "badge-soft badge-error" },
};

/** The items whose title contains the text, ignoring case and surrounding spaces. No text keeps every item. */
export function filterItemsByTitle<T extends Pick<ItemSummary, "title">>(items: T[], text: string): T[] {
  const q = text.trim().toLowerCase();
  return q ? items.filter((i) => i.title.toLowerCase().includes(q)) : items;
}

/** A stage whose worker is gone is not running, whatever the log still says, so its badge says what is true. */
export function stageBadge(status: StageStatus, workerGone: boolean): { text: string; cls: string } {
  return workerGone ? { text: "Worker is gone", cls: "badge-soft badge-error" } : STATUS[status];
}

/** What the person is told about a worker whose terminal is gone, by the stage it was working on. Written by the factory, so it is never worker text. */
export function lostHint(lost: Pick<LostWorker, "stage" | "restartable">, round = 1): string {
  if (lost.stage === "plan") {
    return "The scout's terminal no longer exists, as after the Mac was restarted, so the plan will never be finished by itself. Restarting stops the old scout and starts a new one from your idea. Nothing in your code changes.";
  }
  if (!lost.restartable) {
    return "The worker that was running the review gate is gone. Its build is already finished and committed on its branch, so a new worker would do the whole build again, and the gate can only be run and answered inside that worker's own terminal. So nothing is restarted for you.";
  }
  const from = round > 1 ? "the plan and your request for changes" : "the plan";
  return `The worker's terminal no longer exists, as after the Mac was restarted, so the build will never go on by itself. Restarting first saves everything the worker wrote, committed or not, then starts a new worker from ${from}. The new worker does not remember the old one. The Activity tab says where the saved copy is.`;
}

/** What is left to do for a gate whose worker is gone when its own pull request cannot be gone on from. */
export const GATE_BY_HAND = "Finish the gate by hand in its checkout, or delete this item.";

/**
 * What the person is told about going on from the pull request a lost gate opened, once the factory has read the gate's own run and GitHub. Null while that is not known.
 * Written by the factory: the pull request's address is shown as a link by the screen, and the reason is the factory's own.
 */
export function continueText(c: Pick<GateContinuation, "available" | "reason" | "state"> | null): string | null {
  if (!c) return null;
  if (!c.available) return `Going on from the gate's own pull request is not possible: ${c.reason ?? "the gate has not finished"}. ${GATE_BY_HAND}`;
  return c.state === "merged"
    ? "The gate had already finished its steps and opened a pull request, and GitHub shows it merged. Continuing marks the gate passed and the pull request ready and merged here, and the item is done."
    : "The gate had already finished its steps and opened a pull request, and GitHub shows it open with no failing checks. Continuing moves the item on to PR & CI and has firstmate follow the pull request, as the worker's hand-off would have.";
}

/** The one line a board card shows in place of the stage's own detail while the worker is gone, because that detail still says it is working. */
export function lostCardLine(attention: Pick<Attention, "kind"> | null | undefined): string | null {
  if (attention?.kind === "worker-lost") return "Open it to restart the worker. Its changes are saved first.";
  if (attention?.kind === "gate-lost") return "Open it: the gate may already have finished.";
  return null;
}

/** The plan scout can be thrown away and started again while it is working or waiting for a person. It only reads the code, so nothing of yours is lost. */
export function canRestartPlan(current: StageId | null, status: StageStatus | undefined): boolean {
  return current === "plan" && (status === "running" || status === "needs-human");
}

/** More changes can be asked for once the PR is ready to merge or merged, and not while the item is rejected. */
export function canContinue(mergeStatus: StageStatus | undefined, stopped: boolean | undefined): boolean {
  return !stopped && (mergeStatus === "awaiting-approval" || mergeStatus === "done");
}

/** What the person is told about where their request for changes goes. */
export function continueHint(mergeStatus: StageStatus | undefined): string {
  return mergeStatus === "done"
    ? "The PR is merged and its worker is gone, so a new worker starts from the updated main branch. It is given the plan, the merged PR and your request, but it does not remember the first round."
    : "The worker is still on this branch, so it makes the changes and updates the same PR. Build, Gate and PR & CI run again before you can merge.";
}

/** What the person is told before an item is deleted, by how far it got. */
export function deleteWarning(current: StageId | null, planStatus: StageStatus | undefined): string {
  if (current === null) return "Removes the factory's record only. The merged change stays.";
  if (current === "plan" && planStatus === "pending") return "Delete this item? Nothing has run.";
  return "This stops the worker and discards what it did. Its files are set aside on this machine. A PR it opened on GitHub is not closed.";
}

/** How often an open job looks at its worker's terminal for a question it is stopped at. The look is read-only. */
export const SCREEN_POLL_MS = 4000;

/**
 * A terminal breaks its lines at its own width, so a sentence arrives cut in the middle and ragged once the box wraps it again.
 * A line that was cut that way is joined to the one after it. That is a long line with spaces in it, followed by a line at the same indent.
 * A short line, a blank line, a path (no spaces), a line that starts a list, and a line indented differently are never joined to what follows.
 */
export function reflowScreenText(text: string, longLine = 60): string {
  const indent = (l: string) => l.length - l.trimStart().length;
  const out: string[] = [];
  let joining = false;
  for (const line of text.split("\n")) {
    const previous = out[out.length - 1];
    const startsList = /^\s*(?:[-*\u2022]|\d+[.)])\s/.test(line);
    if (joining && previous !== undefined && line.trim() !== "" && !startsList && indent(line) === indent(previous)) {
      out[out.length - 1] = `${previous} ${line.trim()}`;
    } else {
      out.push(line);
    }
    // Whether the line after this one continues it depends on this line as the terminal cut it, not on what it has been joined into.
    joining = line.length >= longLine && /\S\s+\S/.test(line.trim());
  }
  return out.join("\n");
}

/** Only a local Lavish address is ever turned into a link: the person is about to click it, and the worker's files are not to be trusted with where it goes. */
export function safeBoardUrl(url: string | null | undefined): string | null {
  return url && /^http:\/\/127\.0\.0\.1:\d{2,5}\/session\/[0-9a-f]{8,64}$/.test(url) ? url : null;
}

/** Only a GitHub pull request URL is ever turned into a link. */
export function safePrUrl(url: string | null | undefined): string | null {
  return url && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url) ? url : null;
}

/**
 * Call `onChange` whenever the server says an item changed. Returns a function that stops listening.
 * The event payload carries only the item id and project, never any worker text.
 */
export function onItemEvents(onChange: (itemId: string) => void): () => void {
  const controller = new AbortController();
  subscribe(
    (m) => {
      if (m.event !== "item.updated" && m.event !== "item.created" && m.event !== "item.deleted") return;
      try {
        const data = JSON.parse(m.data) as { id?: unknown };
        if (typeof data.id === "string") onChange(data.id);
      } catch {
        // ignore a malformed event
      }
    },
    () => undefined,
    controller.signal,
  );
  return () => controller.abort();
}

/** The server refused to start a worker because real workers have not been turned on. The person can turn them on, and then it can go ahead. */
export const isConsentError = (err: unknown): boolean => err instanceof ApiError && err.code === "missions-not-confirmed";

/**
 * A worker has stopped and is waiting for the person to decide something, and the review gate is not what it is waiting on, which has its own screen.
 * Then the dialog says so, shows what the worker asks, and puts the answer box right under it.
 */
export function waitsForDecision(current: StageId | null, status: StageStatus | undefined, gateOpen: boolean): boolean {
  return current !== null && current !== "brief" && status === "needs-human" && !gateOpen;
}

/** How many items wait for a person to act. Failed and stopped items show as problems but are not counted. */
export function countNeedsYou(items: Pick<ItemSummary, "attention">[]): number {
  return items.filter((i) => i.attention?.level === "action").length;
}

/** Items that need action first, otherwise in the given order. Stable, so it only reorders what must move up. */
export function attentionFirst<T extends Pick<ItemSummary, "attention">>(items: T[]): T[] {
  const rank = (i: T) => (i.attention?.level === "action" ? 0 : i.attention ? 1 : 2);
  return items.map((item, n) => ({ item, n })).sort((a, b) => rank(a.item) - rank(b.item) || a.n - b.n).map((x) => x.item);
}

/** Keep only items that need action, when the "Needs you" filter is on. */
export function filterNeedsYou<T extends Pick<ItemSummary, "attention">>(items: T[], on: boolean): T[] {
  return on ? items.filter((i) => i.attention?.level === "action") : items;
}

export const ATTENTION_STYLE: Record<"action" | "problem", { badge: string; edge: string; icon: string }> = {
  action: { badge: "badge-warning", edge: "border-l-4 border-l-warning bg-warning/10", icon: "\u25CF" },
  problem: { badge: "badge-error badge-soft", edge: "border-l-4 border-l-error bg-error/5", icon: "\u25B2" },
};

export const APP_TITLE = "Software Factory";

export function titleWithCount(count: number): string {
  return count > 0 ? `(${count}) ${APP_TITLE}` : APP_TITLE;
}
