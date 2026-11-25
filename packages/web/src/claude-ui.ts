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

/** What a new agent or command starts with, so there is a shape to fill in instead of a blank page. */
export const NEW_FILE_STARTER = {
  agent: "You are a ...\n\nWhen you are asked to ..., do this:\n\n1. First ...\n2. Then ...\n\nKeep your answer short and say what you checked.\n",
  command: "Describe what Claude should do when this command is run.\n\nYou can use $ARGUMENTS for what is typed after the command's name.\n",
  "claude-md": "# Instructions for Claude\n\n## How I like to work\n\n- ...\n",
} as const satisfies Record<ItemKind, string>;

/** The name rule for one part of an agent's or command's name. The form says so before anything is sent. */
const NAME_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** What is wrong with a name for a new agent or command, in words, or null when it is fine. An empty box says nothing yet. */
export function newFileNameProblem(kind: ItemKind, name: string): string | null {
  if (kind === "claude-md" || name === "") return null;
  const parts = name.split("/");
  if (kind === "agent" && parts.length > 1) return "An agent's name is one word, with no /";
  if (parts.length > 4) return "A command can be at most four folders deep";
  if (/\s/.test(name)) return "A name cannot have spaces. Use dashes, like run-tests";
  if (parts.some((p) => p === "")) return "A name cannot have an empty part";
  if (parts.some((p) => !/^[A-Za-z0-9]/.test(p))) return "Each part of a name has to start with a letter or a digit";
  if (parts.some((p) => !NAME_PART.test(p))) return "Use only letters, digits, dots, dashes and underscores";
  return null;
}

/** Where a new file will be in the Claude folder, for the line under the name box. */
export function newFileWhere(kind: ItemKind, name: string): string {
  if (kind === "claude-md") return "CLAUDE.md";
  return `${kind === "agent" ? "agents" : "commands"}/${name === "" ? "name" : name}.md`;
}
