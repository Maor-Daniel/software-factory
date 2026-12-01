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
  ".secret": "the page's local sign-in token",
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

/** What a restart cuts short, said before the click so nobody finds out afterwards. */
export const REDEPLOY_INTERRUPTS = [
  "Presentation workers that are running stop, and their current turn is lost.",
  "Chat and Dreamer answers that are still being written stop where they are.",
  "Open pages lose their live connection for a moment and reconnect on their own.",
];

/** The part of the redeploy status the screen decides from. */
export interface RedeployFacts {
  supported: boolean;
  branch: string | null;
  upstream: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  job: { state: "running" | "failed" | "restarting" } | null;
}

/** "a1b2c3d" from a full commit id, or a dash when there is none. */
export function shortCommit(id: string | null): string {
  return id ? id.slice(0, 7) : "-";
}

/**
 * Why the button cannot be used now, or null. It repeats what the server checks, so a refusal is explained before the click, and the server still has the last word.
 */
export function redeployBlocker(s: RedeployFacts, pull: boolean): string | null {
  if (!s.supported) return "Not available here.";
  if (s.job?.state === "running" || s.job?.state === "restarting") return "A redeploy is already running.";
  if (s.branch === null) return "The checkout is not on a branch.";
  if (!pull) return null;
  if (s.upstream === null) return `${s.branch} does not track a branch on origin. Turn off "Pull" to rebuild what is checked out.`;
  // With nothing behind, a pull moves no file, so uncommitted work is only in the way when origin has something to bring.
  if (s.dirty && s.behind > 0) return `The checkout has uncommitted changes and ${s.upstream} has ${s.behind} newer commit${s.behind === 1 ? "" : "s"}, so it cannot be pulled. Commit or stash them, or turn off "Pull".`;
  if (s.ahead > 0 && s.behind > 0) return `${s.branch} has diverged from ${s.upstream} (${s.ahead} ahead, ${s.behind} behind). Fix that by hand, or turn off "Pull".`;
  return null;
}

/** One line on how the checkout compares with origin. */
export function redeployDrift(s: { upstream: string | null; ahead: number; behind: number }): string {
  if (s.upstream === null) return "Not tracking a branch on origin";
  if (s.behind === 0 && s.ahead === 0) return `Up to date with ${s.upstream}`;
  if (s.behind > 0 && s.ahead > 0) return `${s.behind} behind and ${s.ahead} ahead of ${s.upstream}`;
  return s.behind > 0 ? `${s.behind} behind ${s.upstream}` : `${s.ahead} ahead of ${s.upstream}`;
}

/** Whether the server that answers is a new one: it has a boot id and it is not the one the page saw before. */
export function hasRestarted(before: string, now: string | null | undefined): boolean {
  return typeof now === "string" && now !== "" && now !== before;
}
