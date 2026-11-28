import type { ChangePull, IntentSource, PullFilter, PullRequest } from "@factory/core";
import { dayLabel } from "./activity-ui";
import { subscribe } from "./api";

export const PULL_FILTERS: { id: PullFilter; label: string }[] = [
  { id: "active", label: "Merged + open" },
  { id: "merged", label: "Merged" },
  { id: "open", label: "Open" },
  { id: "closed", label: "Closed" },
  { id: "all", label: "All" },
];

export const STATE_BADGE: Record<PullRequest["state"], { text: string; cls: string }> = {
  merged: { text: "Merged", cls: "badge-soft badge-secondary" },
  open: { text: "Open", cls: "badge-soft badge-success" },
  closed: { text: "Closed", cls: "badge-soft badge-error" },
};

/** Says where the intent came from, so a description somebody wrote is never mistaken for what the captain asked for. */
export const INTENT_BADGE: Record<IntentSource, { text: string; cls: string; hint: string }> = {
  "factory-item": { text: "Factory item", cls: "badge-soft badge-primary", hint: "What was asked for in the factory, in the captain's words." },
  pr: { text: "PR description", cls: "badge-soft badge-info", hint: "What the author wrote on GitHub. The factory did not check it." },
  none: { text: "No stated intent", cls: "badge-ghost", hint: "This pull request has no description and was not opened by a factory item." },
};

/** When a change happened: when it was merged or closed, else when it was opened. */
export const happenedAt = (p: Pick<PullRequest, "merged_at" | "closed_at" | "created_at">): string => p.merged_at ?? p.closed_at ?? p.created_at;

export function groupPullsByDay(pulls: ChangePull[], now: number = Date.now()): { day: string; pulls: ChangePull[] }[] {
  const groups: { day: string; pulls: ChangePull[] }[] = [];
  for (const p of pulls) {
    const day = dayLabel(happenedAt(p), now);
    const last = groups.at(-1);
    if (last?.day === day) last.pulls.push(p);
    else groups.push({ day, pulls: [p] });
  }
  return groups;
}

export type PatchLineKind = "hunk" | "add" | "del" | "note" | "ctx";
export interface PatchLine {
  kind: PatchLineKind;
  text: string;
}

/** A patch is cut after this many lines on screen, because a browser struggles with a very long list. The rest is on GitHub. */
export const MAX_PATCH_LINES = 1500;

/** Sorts the lines of a patch by how they are coloured. Nothing in a patch is ever read as markup. */
export function patchLines(patch: string): { lines: PatchLine[]; hidden: number } {
  const all = patch.split("\n").map((text): PatchLine => {
    const c = text[0];
    if (text.startsWith("@@")) return { kind: "hunk", text };
    if (c === "+") return { kind: "add", text };
    if (c === "-") return { kind: "del", text };
    if (c === "\\") return { kind: "note", text };
    return { kind: "ctx", text };
  });
  return { lines: all.slice(0, MAX_PATCH_LINES), hidden: Math.max(0, all.length - MAX_PATCH_LINES) };
}

export const LINE_CLASS: Record<PatchLineKind, string> = {
  hunk: "bg-info/10 text-info",
  add: "bg-success/15",
  del: "bg-error/15",
  note: "opacity-60 italic",
  ctx: "",
};

export const FILE_STATUS: Record<string, string> = { added: "Added", removed: "Removed", modified: "Modified", renamed: "Renamed", copied: "Copied", changed: "Changed" };

export const fileStatus = (status: string): string => FILE_STATUS[status] ?? status;

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The first non-empty line of a text, cut to fit one row. */
export function firstLine(text: string | null, max = 160): string {
  const line = (text ?? "").split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Call `onChange` whenever the server says pull requests or an item changed. Returns a function that stops listening. */
export function onChangesEvents(onChange: () => void): () => void {
  const controller = new AbortController();
  subscribe(
    (m) => {
      if (m.event === "changes.updated" || m.event === "item.updated" || m.event === "item.created" || m.event === "item.deleted") onChange();
    },
    () => undefined,
    controller.signal,
  );
  return () => controller.abort();
}
