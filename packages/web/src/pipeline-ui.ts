import type { ItemSummary, StageId, StageStatus } from "@factory/core";
import { subscribe } from "./api";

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
      if (m.event !== "item.updated" && m.event !== "item.created") return;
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
