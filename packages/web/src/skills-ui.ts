import type { SkillRow, SkillScope, SkillSource, SyncState } from "@factory/core";
import { ApiError } from "./api";

export const STATE: Record<SyncState, { text: string; cls: string }> = {
  "in-sync": { text: "In sync", cls: "badge-soft badge-success" },
  missing: { text: "Not installed", cls: "badge-ghost" },
  outdated: { text: "Update available", cls: "badge-soft badge-warning" },
  drift: { text: "Edited outside", cls: "badge-soft badge-warning" },
  conflict: { text: "Conflict", cls: "badge-soft badge-error" },
  "foreign-copy": { text: "Different copy", cls: "badge-soft badge-error" },
  blocked: { text: "Blocked", cls: "badge-soft badge-error" },
  "no-target": { text: "No checkout", cls: "badge-ghost" },
};

export const SOURCE: Record<SkillSource, { text: string; cls: string }> = {
  factory: { text: "Factory", cls: "badge-soft badge-primary" },
  linked: { text: "Linked", cls: "badge-soft badge-info" },
  "tool-managed": { text: "Tool", cls: "badge-soft badge-secondary" },
  unmanaged: { text: "Not managed", cls: "badge-ghost" },
  "app-managed": { text: "App", cls: "badge-ghost" },
  other: { text: "Other", cls: "badge-ghost" },
};

export const sameScope = (a: SkillScope, b: SkillScope): boolean => JSON.stringify(a) === JSON.stringify(b);

export const scopeId = (scope: SkillScope): string => (scope.kind === "global" ? "global" : `project:${scope.project}`);

export const scopeLabel = (scope: SkillScope): string => (scope.kind === "global" ? "Global" : scope.project);

/** API path of one skill. */
export function skillUrl(scope: SkillScope, name: string): string {
  const n = encodeURIComponent(name);
  return scope.kind === "global" ? `/api/skills/global/${n}` : `/api/projects/${encodeURIComponent(scope.project)}/skills/${n}`;
}

export interface PrimaryAction {
  action: "adopt" | "install" | "overwrite";
  label: string;
}

/** The one action a row offers directly in the table. Everything else lives in the detail dialog. */
export function primaryAction(row: SkillRow): PrimaryAction | null {
  if (row.actions.includes("adopt")) return { action: "adopt", label: "Adopt" };
  if (row.actions.includes("install")) {
    const label = row.state === "outdated" ? "Update" : row.state === "in-sync" ? "Track" : "Install";
    return { action: "install", label };
  }
  if (row.actions.includes("overwrite")) return { action: "overwrite", label: "Review" };
  return null;
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return err instanceof Error ? err.message : String(err);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

/** The rule the factory applies to a skill's name. The form says so before anything is sent. */
export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** What is wrong with a name for a new skill, in words, or null when it is fine. An empty box says nothing, because nothing has been typed yet. */
export function skillNameProblem(name: string): string | null {
  if (name === "") return null;
  if (name.length > 100) return "A name can be at most 100 characters";
  if (/\s/.test(name)) return "A name cannot have spaces. Use dashes, like write-tests";
  if (!/^[A-Za-z0-9]/.test(name)) return "A name has to start with a letter or a digit";
  if (!SKILL_NAME.test(name)) return "Use only letters, digits, dots, dashes and underscores";
  return null;
}

/** A name from a few words, the way a person would write it: lowercase, joined with dashes. */
export function suggestSkillName(words: string): string {
  return words
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-{2,}/g, "-")
    .replace(/-+$/, "")
    .slice(0, 100);
}

/** What a new skill starts with, so the person has a shape to fill in instead of a blank page. */
export const STARTER_BODY = `# Title

Say what this skill is for, and when it applies.

## Steps

1. First do this.
2. Then this.

## Notes

Anything the agent should keep in mind.
`;

/** One line about a skill found in a repository, for the list the person chooses from. */
export function foundDetail(f: { files: number; bytes: number; path: string }): string {
  return `${f.files} ${f.files === 1 ? "file" : "files"}, ${formatBytes(f.bytes)}, in ${f.path === "." ? "the top folder" : f.path}`;
}

/** Whether a skill that was found can be chosen: it has to be a valid skill, and not one the factory already has. */
export function canImportFound(f: { problems: string[]; exists: boolean }): boolean {
  return f.problems.length === 0 && !f.exists;
}

/** What an import did, as one sentence for the page behind the dialog. */
export function importSummary(res: { imported: string[]; skipped: { name: string; reason: string }[] }): string {
  const done = res.imported.length === 0 ? "" : `Imported ${res.imported.join(", ")}.`;
  const skipped = res.skipped.length === 0 ? "" : `Skipped ${res.skipped.map((s) => `${s.name} (${s.reason})`).join(", ")}.`;
  return [done, skipped].filter(Boolean).join(" ") || "Nothing was imported.";
}
