import type { DreamBrief, Coverage, DreamMeta, DreamTopic, FeasibilityVerdict } from "@factory/core";

/** What the "Not sure, suggest something" button sends. Dreamer's prompt knows this phrase, and a test holds it to the core's. */
export const NOT_SURE_PHRASE = "Not sure, suggest something.";

/** What a person sees while a message is still arriving: everything before the first `dream` or `ask` block starts, so a half-written one never flashes by. */
export function visibleText(partial: string): string {
  const at = partial.search(/^[ \t]*```(?:ask|dream)\b/m);
  return (at === -1 ? partial : partial.slice(0, at)).trimEnd();
}

export const TOPIC_LABEL: Record<DreamTopic, string> = {
  problem: "Problem",
  users: "Users",
  outcome: "Outcome",
  data: "Data",
  where: "Where",
  scale: "Scale",
  constraints: "Constraints",
};

/** The seven topics in the order they are usually asked. The page imports only types from the core, so this list is kept here and a test holds it to the core's. */
export const TOPICS = Object.keys(TOPIC_LABEL) as DreamTopic[];

export const TOPIC_HINT: Record<DreamTopic, string> = {
  problem: "What is hard today, and for whom",
  users: "Who would use it, and who is affected",
  outcome: "What success looks like",
  data: "What information it touches, and how sensitive",
  where: "Where it runs and what it connects to",
  scale: "How many users, how often, how soon",
  constraints: "Regulation, budget, deadline, what it must never do",
};

export const COVERAGE_LABEL: Record<Coverage, string> = { open: "Not discussed", covered: "Covered", assumed: "Assumed, not confirmed" };

export interface TopicDot {
  topic: DreamTopic;
  label: string;
  state: Coverage;
  /** For a screen reader and the tooltip: the topic, where it stands, and what it is about. */
  title: string;
}

/** The seven topics in order, for the checklist strip: filled when covered, hollow when assumed, empty when open. */
export function topicDots(dream: Pick<DreamMeta, "coverage">): TopicDot[] {
  return TOPICS.map((topic) => ({ topic, label: TOPIC_LABEL[topic], state: dream.coverage[topic], title: `${TOPIC_LABEL[topic]}: ${COVERAGE_LABEL[dream.coverage[topic]].toLowerCase()}. ${TOPIC_HINT[topic]}` }));
}

export function coverageSummary(dream: Pick<DreamMeta, "coverage">): string {
  const states = TOPICS.map((t) => dream.coverage[t]);
  const covered = states.filter((s) => s === "covered").length;
  const assumed = states.filter((s) => s === "assumed").length;
  const open = states.length - covered - assumed;
  const parts = [`${covered} of ${states.length} covered`];
  if (assumed > 0) parts.push(`${assumed} assumed`);
  if (open > 0) parts.push(`${open} open`);
  return parts.join(", ");
}

export const VERDICT_LABEL: Record<FeasibilityVerdict, string> = {
  feasible: "Looks feasible",
  "feasible-with-conditions": "Feasible, with conditions",
  unclear: "Unclear",
  "not-feasible": "Not feasible as described",
};

export const VERDICT_STYLE: Record<FeasibilityVerdict, string> = {
  feasible: "badge-success",
  "feasible-with-conditions": "badge-info",
  unclear: "badge-warning",
  "not-feasible": "badge-error",
};

/** The button lights up only when the worker says the dream is ready and it has not been brought over already. */
export function canPromote(dream: Pick<DreamMeta, "ready" | "promoted">): boolean {
  return dream.ready && dream.promoted === null;
}

export interface BriefField {
  key: keyof Omit<DreamBrief, "open_questions">;
  label: string;
  rows: number;
}

/** The brief as the person edits it, in reading order. */
export const BRIEF_FIELDS: BriefField[] = [
  { key: "title", label: "Title", rows: 1 },
  { key: "summary", label: "What the system would be", rows: 3 },
  ...TOPICS.map((t): BriefField => ({ key: t, label: TOPIC_LABEL[t], rows: 2 })),
];

/** Open questions are edited as one per line. Blank lines go. */
export const linesOf = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

/** Whether the brief says anything yet, so an empty card can say so instead of showing nine empty rows. */
export function briefIsEmpty(brief: DreamBrief): boolean {
  return BRIEF_FIELDS.every((f) => brief[f.key] === "") && brief.open_questions.length === 0;
}

export const dreamName = (dream: Pick<DreamMeta, "title">): string => (dream.title.trim() === "" ? "New dream" : dream.title);
