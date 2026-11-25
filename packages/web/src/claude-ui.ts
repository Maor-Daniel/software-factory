import type { AccountRow, ItemKind } from "@factory/core";

export const KIND_LABEL: Record<ItemKind, string> = {
  "claude-md": "Global instructions",
  agent: "Agent",
  command: "Command",
};

/** The tabs of the files table: everything, then one per kind. */
export const KIND_TABS: { id: "all" | ItemKind; label: string }[] = [
  { id: "all", label: "All" },
  { id: "claude-md", label: "CLAUDE.md" },
  { id: "agent", label: "Agents" },
  { id: "command", label: "Commands" },
];

export interface RowAction {
  action: "adopt" | "install" | "review";
  label: string;
}

/**
 * The one action a row offers directly in the table. A file that was edited on either side, or that differs, is reviewed in the dialog,
 * because every way out of it replaces something.
 */
export function rowAction(row: AccountRow): RowAction | null {
  if (row.actions.includes("adopt")) return { action: "adopt", label: "Adopt" };
  if (row.actions.includes("install")) return { action: "install", label: row.state === "outdated" ? "Update" : row.state === "in-sync" ? "Track" : "Install" };
  if (row.actions.includes("overwrite") || row.actions.includes("pull")) return { action: "review", label: "Review" };
  return null;
}

/** How many of each state, for the line under the table. */
export function needsAttention(rows: AccountRow[]): number {
  return rows.filter((r) => r.state === "drift" || r.state === "conflict" || r.state === "foreign-copy" || r.state === "outdated").length;
}

/** A date from the CLI, or the text as it came when it is not one. */
export function loginExpiry(value: string | null): string | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? value : new Date(t).toLocaleDateString();
}

export function itemUrl(id: string): string {
  return `/api/claude/item?id=${encodeURIComponent(id)}`;
}

export interface PatchLine {
  text: string;
  kind: "add" | "del" | "hunk" | "context";
}

/**
 * The lines of a unified diff worth showing: everything from the first hunk on.
 * The file headers before it are dropped by their place and never by what a line starts with, because a removed line whose text starts
 * with "-- " is printed as "--- ...", and an added line that starts with "++ " as "+++ ...", and both are real changes.
 */
export function patchLines(patch: string): PatchLine[] {
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop(); // the newline that ends the diff
  const start = lines.findIndex((l) => l.startsWith("@@"));
  if (start === -1) return [];
  return lines.slice(start).map((text) => ({
    text,
    kind: text.startsWith("@@") ? "hunk" : text.startsWith("+") ? "add" : text.startsWith("-") ? "del" : "context",
  }));
}
