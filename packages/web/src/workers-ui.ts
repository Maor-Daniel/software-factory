import type { WorkerInput, WorkerStatus, WorkerView } from "@factory/core";

// The browser bundle does not import core as a value, so the preset table is repeated here. A test keeps it in step with core.
export const PRESET_OPTIONS = [
  { id: "ask", label: "Ask", web: false, scaffold: "Answer this question from the entry's notes and references:\n\n" },
  { id: "research", label: "Research", web: true, scaffold: "Research this topic on the web. Cite every source with its address. Put the findings in your answer:\n\n" },
  { id: "email", label: "Write an email", web: false, scaffold: "Write an email. Save the finished email to email.md and put a short summary in your answer:\n\n" },
  { id: "presentation", label: "Presentation", web: false, scaffold: "Write an outline for a presentation as Markdown, one slide per second-level heading. Save it to slides.md:\n\n" },
  { id: "custom", label: "Custom", web: false, scaffold: "" },
] as const;
export type PresetId = (typeof PRESET_OPTIONS)[number]["id"];

export const STATUS_LABEL: Record<WorkerStatus, string> = { queued: "Queued", running: "Running", done: "Done", failed: "Failed", cancelled: "Cancelled" };
export const STATUS_BADGE: Record<WorkerStatus, string> = { queued: "badge-ghost", running: "badge-info", done: "badge-success", failed: "badge-error", cancelled: "badge-warning" };

export const isLive = (w: Pick<WorkerView, "status">) => w.status === "queued" || w.status === "running";
export const runningCount = (ws: Pick<WorkerView, "status">[]) => ws.filter(isLive).length;

export interface WorkerForm {
  preset: PresetId;
  prompt: string;
  agent: string;
  skills: string[];
  notes: boolean;
  references: boolean;
  web: boolean;
}

/** What a preset fills in. The person can change all of it. */
export function formFor(preset: PresetId): WorkerForm {
  const p = PRESET_OPTIONS.find((o) => o.id === preset) ?? PRESET_OPTIONS[4];
  return { preset: p.id, prompt: p.scaffold, agent: "", skills: [], notes: true, references: true, web: p.web };
}

/** The body for starting a worker, or why it cannot be started yet. */
export function createBody(f: WorkerForm): { ok: true; body: WorkerInput } | { ok: false; why: string } {
  const prompt = f.prompt.trim();
  const scaffold = PRESET_OPTIONS.find((o) => o.id === f.preset)?.scaffold.trim() ?? "";
  if (prompt === "" || prompt === scaffold) return { ok: false, why: "Say what the worker should do" };
  return { ok: true, body: { preset: f.preset, prompt, agent: f.agent === "" ? null : f.agent, skills: f.skills, options: { notes: f.notes, references: f.references, web: f.web } } };
}

/** Notes with a worker's answer added at the end. The save is sent with the updated_at that was seen, so it cannot overwrite a newer edit. */
export function notesWithAnswer(notes: string, w: Pick<WorkerView, "title" | "result">): string | null {
  if (!w.result || w.result.trim() === "") return null;
  const head = w.title.replace(/\s+/g, " ").trim();
  return `${notes.trimEnd()}${notes.trim() === "" ? "" : "\n\n"}### ${head}\n\n${w.result.trim()}\n`;
}

/** One line for the list: what it is doing, or how it ended. */
export function workerLine(w: WorkerView): string {
  if (w.status === "running") return w.activity ?? "Starting";
  if (w.status === "queued") return "Waiting for a free place";
  if (w.status === "failed") return w.error?.summary ?? "Failed";
  if (w.status === "cancelled") return "Stopped";
  return `${w.turns} turn${w.turns === 1 ? "" : "s"}${w.files.length > 0 ? `, ${w.files.length} file${w.files.length === 1 ? "" : "s"}` : ""}`;
}
