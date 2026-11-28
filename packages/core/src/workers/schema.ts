import { z } from "zod";

export const WORKER_ID = /^wk-[0-9a-f]{8}$/;
export const WORKER_PRESETS = ["ask", "research", "email", "presentation", "custom"] as const;
export const WORKER_STATUSES = ["queued", "running", "done", "failed", "cancelled"] as const;
export type WorkerStatus = (typeof WORKER_STATUSES)[number];

/** What a worker may write, and how much of it is kept. */
export const MAX_RESULT_BYTES = 256 * 1024;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_FILES = 20;
export const MAX_PROMPT_CHARS = 20_000;

/** A preset only fills the dialog. Every stored worker has the same shape. */
export const PRESETS: Record<(typeof WORKER_PRESETS)[number], { label: string; web: boolean; scaffold: string }> = {
  ask: { label: "Ask", web: false, scaffold: "Answer this question from the entry's notes and references:\n\n" },
  research: { label: "Research", web: true, scaffold: "Research this topic on the web. Cite every source with its address. Put the findings in your answer:\n\n" },
  email: { label: "Write an email", web: false, scaffold: "Write an email. Save the finished email to email.md and put a short summary in your answer:\n\n" },
  presentation: { label: "Presentation", web: false, scaffold: "Write an outline for a presentation as Markdown, one slide per second-level heading. Save it to slides.md:\n\n" },
  custom: { label: "Custom", web: false, scaffold: "" },
};

export const WorkerSchema = z.object({
  id: z.string().regex(WORKER_ID),
  entry: z.string().regex(/^n-[0-9a-f]{8}$/),
  title: z.string().min(1).max(200),
  preset: z.enum(WORKER_PRESETS),
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS),
  /** `agent:<name>` of a Claude account item, or null for no agent. */
  agent: z.string().nullable().default(null),
  skills: z.array(z.string()).default([]),
  /** The interview this worker was made from, when it was. */
  interview: z.string().regex(/^iv-[0-9a-f]{8}$/).nullable().default(null),
  options: z.object({ notes: z.boolean().default(true), references: z.boolean().default(true), web: z.boolean().default(false) }).default({ notes: true, references: true, web: false }),
  status: z.enum(WORKER_STATUSES),
  session_id: z.string().nullable().default(null),
  created_at: z.string().min(1),
  started_at: z.string().nullable().default(null),
  finished_at: z.string().nullable().default(null),
  error: z.object({ code: z.string(), summary: z.string() }).nullable().default(null),
  turns: z.number().int().nonnegative().default(0),
  /** Files the worker made that were not put in the entry, with the reason. Never the text that matched. */
  kept_private: z.array(z.string()).default([]),
});
export type Worker = z.infer<typeof WorkerSchema>;

export interface WorkerView extends Worker {
  result: string | null;
  files: { path: string; bytes: number }[];
  /** What it is doing now, while it runs. Held in memory only. */
  activity: string | null;
}

export interface WorkerInput {
  title?: string;
  preset?: string;
  prompt?: string;
  agent?: string | null;
  skills?: string[];
  interview?: string | null;
  options?: { notes?: boolean; references?: boolean; web?: boolean };
}
