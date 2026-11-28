import type { WorkspaceEntry, WorkspaceEntryView } from "@factory/core";
import { type KeyValueStore } from "./search-ui";

const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/; // same rule as core, which the browser bundle does not import as a value

export const KIND_OPTIONS: { id: WorkspaceEntry["kind"]; label: string }[] = [
  { id: "research", label: "Research" },
  { id: "presentation", label: "Presentation" },
  { id: "learning", label: "Learning" },
  { id: "other", label: "Other" },
];
export const STATUS_OPTIONS: { id: WorkspaceEntry["status"]; label: string }[] = [
  { id: "open", label: "Open" },
  { id: "in-progress", label: "In progress" },
  { id: "done", label: "Done" },
];
export const KIND_LABEL = Object.fromEntries(KIND_OPTIONS.map((k) => [k.id, k.label])) as Record<WorkspaceEntry["kind"], string>;
export const STATUS_LABEL = Object.fromEntries(STATUS_OPTIONS.map((s) => [s.id, s.label])) as Record<WorkspaceEntry["status"], string>;

/** What the Workspace tab starts from. Kept in this browser only. */
export interface WorkspacePrefs {
  kind: string;
  status: string;
  project: string;
  sort: "edited" | "title";
  inNotes: boolean;
}
export const DEFAULT_PREFS: WorkspacePrefs = { kind: "", status: "", project: "", sort: "edited", inNotes: true };
const PREFS_KEY = "factory.workspace.prefs";

/** Storage that is missing, throws or holds something odd is the same as storage that is empty. */
export function loadPrefs(store: KeyValueStore | null): WorkspacePrefs {
  try {
    const raw = JSON.parse(store?.getItem(PREFS_KEY) ?? "null") as Partial<WorkspacePrefs> | null;
    if (!raw || typeof raw !== "object") return DEFAULT_PREFS;
    return {
      kind: KIND_OPTIONS.some((k) => k.id === raw.kind) ? (raw.kind as string) : "",
      status: STATUS_OPTIONS.some((s) => s.id === raw.status) ? (raw.status as string) : "",
      project: typeof raw.project === "string" && PROJECT_NAME.test(raw.project) ? raw.project : "",
      sort: raw.sort === "title" ? "title" : "edited",
      inNotes: raw.inNotes !== false,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function savePrefs(store: KeyValueStore | null, prefs: WorkspacePrefs): void {
  try {
    store?.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // The choices last until the page is closed.
  }
}

/** Every word must be in the title or a tag. A word in an entry's notes counts when the server found the entry for the same words. */
export function filterEntries(entries: WorkspaceEntry[], query: string, prefs: WorkspacePrefs, inNotes: ReadonlySet<string> = new Set()): WorkspaceEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w !== "");
  const out = entries.filter((e) => {
    if (prefs.kind !== "" && e.kind !== prefs.kind) return false;
    if (prefs.status !== "" && e.status !== prefs.status) return false;
    if (prefs.project !== "" && !e.links.projects.includes(prefs.project)) return false;
    if (words.length === 0) return true;
    if (prefs.inNotes && inNotes.has(e.id)) return true;
    const hay = [e.title, ...e.tags].join(" ").toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  return prefs.sort === "title" ? out.sort((a, b) => a.title.localeCompare(b.title)) : out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

/** What the new work item dialog starts with when an entry is sent to the pipeline. The idea is capped at what a work item accepts. */
export function pipelinePrefill(entry: WorkspaceEntryView): { title: string; idea: string; references: string[]; project: string } {
  const head = `From workspace entry "${entry.title}" (${KIND_LABEL[entry.kind]}).`;
  const notes = entry.notes.trim();
  return { title: entry.title.slice(0, 200), idea: (notes === "" ? head : `${head}\n\n${notes}`).slice(0, 20_000), references: entry.links.references, project: entry.links.projects.length === 1 ? (entry.links.projects[0] ?? "") : "" };
}
