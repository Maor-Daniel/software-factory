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
