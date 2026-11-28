import type { ToolName, ToolState } from "@factory/core";

/** What each top-level part of a bundle is, in words, so a person can tell what is travelling. */
export const PART_LABEL: Record<string, { title: string; hint: string }> = {
  "factory.json": { title: "Factory identity", hint: "Its id and the pinned tool versions" },
  config: { title: "Settings and stages", hint: "Port, mission switches and the pipeline's stages" },
  projects: { title: "Projects and work items", hint: "Plans, briefs, stage logs and gate records written by agents" },
  skills: { title: "Skills", hint: "The factory's own copies" },
  references: { title: "References", hint: "Notes, tags, screenshots and uploaded files" },
  workspace: { title: "Workspace", hint: "Research, presentation and learning entries with their notes" },
  claude: { title: "Claude account files", hint: "The CLAUDE.md, agents and commands you adopted" },
  ledger: { title: "Event log", hint: "What the factory did, in order" },
};

/** Parts in the order a person thinks of them, so the table does not depend on how the folders happen to sort. */
export function sortParts<T extends { name: string }>(parts: T[]): T[] {
  const order = Object.keys(PART_LABEL);
  const at = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length);
  return [...parts].sort((a, b) => at(a.name) - at(b.name) || a.name.localeCompare(b.name));
}

export function partLabel(name: string): { title: string; hint: string } {
  return PART_LABEL[name] ?? { title: name, hint: "" };
}

/** Why each folder stays behind, for the ones a bundle never carries. */
export const LEFT_OUT_REASON: Record<string, string> = {
  ".cache": "caches that are rebuilt",
  ".secret": "the API token",
  ".tools": "cloned third-party tools",
  ".local": "where repos are checked out here, skill install records and firstmate's working files",
};

export const TOOL_LABEL: Record<ToolName, string> = {
  node: "Node.js",
  git: "git",
  gh: "GitHub CLI (gh)",
  claude: "Claude Code",
  "no-mistakes": "no-mistakes",
  firstmate: "firstmate (commit)",
};

export const TOOL_STATE: Record<ToolState, { text: string; cls: string }> = {
  same: { text: "Matches", cls: "badge-success badge-soft" },
  changed: { text: "Changed", cls: "badge-warning" },
  missing: { text: "Not installed here", cls: "badge-warning" },
  "not-pinned": { text: "Not pinned", cls: "badge-ghost" },
  absent: { text: "Not installed", cls: "badge-ghost" },
};

/** Whether anything is worth pinning or re-pinning: a tool is here and is not what is recorded. */
export function canPin(rows: { state: ToolState }[]): boolean {
  return rows.some((r) => r.state === "not-pinned" || r.state === "changed");
}

/** The name a downloaded bundle gets, the same shape the CLI and the server use. */
export function exportFileName(date: Date = new Date()): string {
  return `software-factory-${date.toISOString().slice(0, 19).replace(/[T:]/g, "-")}.tar.gz`;
}

/** Hand a blob to the browser as a download, without leaving the page. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** "4400" from a port setting, or "" for one that is not a whole number in range. Used to validate the field before it is sent. */
export function parsePort(text: string): number | null {
  if (!/^\d{4,5}$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= 1024 && n <= 65535 ? n : null;
}
