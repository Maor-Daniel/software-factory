import type { Brief, InterviewView, Question, Readiness } from "@factory/core";

/** The same numbers as in the core's interview/schema.ts. The server refuses more, so the browser stops short of it. */
export const MAX_ANSWER_CHARS = 4000;
export const SKIP_OPTIONS = ["You decide", "Skip"] as const;

export const STAGE_LABEL: Record<InterviewView["stage"], string> = { frame: "Framing", discover: "Reading your material", shape: "Shaping the story", draft: "Ready to draft" };

/** The chips of a question: its own suggestions, then "You decide" and "Skip". */
export function chipsFor(q: Pick<Question, "options">): string[] {
  const own = q.options.filter((o) => !SKIP_OPTIONS.some((s) => s.toLowerCase() === o.trim().toLowerCase()));
  return [...own, ...SKIP_OPTIONS];
}

/** A chip clicked again is taken back. "You decide" and "Skip" stand alone, and picking one replaces the others. */
export function togglePick(picks: string[], option: string): string[] {
  if (picks.includes(option)) return picks.filter((p) => p !== option);
  const alone = (SKIP_OPTIONS as readonly string[]).includes(option);
  return alone ? [option] : [...picks.filter((p) => !(SKIP_OPTIONS as readonly string[]).includes(p)), option];
}

/** The body of an answer: the chips and what was typed. */
export function answerBody(picks: string[], text: string): { picks: string[]; text: string } {
  return { picks, text: text.trim() };
}

export function canAnswer(picks: string[], text: string, busy: boolean): boolean {
  return !busy && (picks.length > 0 || text.trim() !== "") && text.length <= MAX_ANSWER_CHARS;
}

/** The questions the person has not answered yet: those of the last message, when it is the coach's. */
export function openQuestions(iv: Pick<InterviewView, "messages" | "status">): Question[] {
  const last = iv.messages[iv.messages.length - 1];
  return last?.role === "assistant" && iv.status === "idle" ? last.questions : [];
}

export const READINESS_ITEMS: { key: keyof Omit<Readiness, "ready">; label: string }[] = [
  { key: "purpose", label: "Purpose" },
  { key: "audience", label: "Audience" },
  { key: "message", label: "Key message" },
  { key: "outline", label: "Outline" },
  { key: "sources", label: "Sources" },
];

/** What the readiness meter says. The person can make the slides before it is ready, and this says what they would be missing. */
export function readinessLine(r: Readiness): string {
  if (r.ready) return r.sources ? "The brief is ready." : "The brief is ready. No sources are noted yet.";
  const missing = READINESS_ITEMS.filter((i) => i.key !== "sources" && !r[i.key]).map((i) => i.label.toLowerCase());
  return `Still missing: ${missing.join(", ")}.`;
}

/** Lines of a textarea as the list the brief keeps. */
export const toList = (text: string): string[] => text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
export const fromList = (items: string[]): string => items.join("\n");

type ListField = "must_include" | "must_avoid" | "do_not_show" | "assumptions" | "open_items" | "hard_questions";
export const LIST_FIELDS: { key: ListField; label: string; hint: string }[] = [
  { key: "must_include", label: "Must include", hint: "One per line" },
  { key: "must_avoid", label: "Must avoid", hint: "One per line" },
  { key: "do_not_show", label: "Do not show", hint: "Names, amounts or scores that must stay off the slides" },
  { key: "assumptions", label: "Assumptions", hint: "What was decided for you" },
  { key: "open_items", label: "Open items", hint: "Still to settle" },
  { key: "hard_questions", label: "Questions the audience will ask", hint: "One per line" },
];
export const TEXT_FIELDS: { key: "purpose" | "audience" | "key_message" | "action" | "format" | "tone"; label: string }[] = [
  { key: "purpose", label: "Purpose" },
  { key: "audience", label: "Audience" },
  { key: "key_message", label: "Key message" },
  { key: "action", label: "What they should do after" },
  { key: "format", label: "Time and format" },
  { key: "tone", label: "Tone" },
];

/** The patch for one edited field, or null when it did not change. */
export function briefPatch(brief: Brief, key: keyof Brief, value: string): Partial<Brief> | null {
  const current = brief[key];
  if (Array.isArray(current)) {
    const next = toList(value);
    return JSON.stringify(next) === JSON.stringify(current) ? null : { [key]: next };
  }
  return value.trim() === current ? null : { [key]: value.trim() };
}

export const formatKiB = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`);

/** What the upload button accepts, and what a person should know before picking a file. */
export const MATERIAL_ACCEPT = ".pdf,.md,.txt,.csv,.tsv,.json";
export const MATERIAL_HINT = "PDF, CSV, Markdown or text. For a spreadsheet or a Word file, export it as CSV or PDF first.";

/** A stopped turn is kept as a failed one with this note (the core's cancel). It is the person's own doing, so the page shows it as a note, not an error. */
export const isStopped = (iv: Pick<InterviewView, "status" | "error">): boolean => iv.status === "failed" && (iv.error ?? "").startsWith("Stopped");
