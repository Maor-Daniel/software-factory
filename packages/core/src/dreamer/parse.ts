import { type Ask } from "../presentation/types";
import { parseAsk } from "../presentation/ask";
import {
  type DreamBrief,
  type Coverage,
  type CoverageMap,
  DREAM_TOPICS,
  type DreamMeta,
  type DreamUpdate,
  DreamUpdateSchema,
  COVERAGE_STATES,
  isDreamTopic,
} from "./types";

export interface ParsedDream {
  /** The message without its blocks, for a person to read. */
  text: string;
  /** The one question for the person, or null when there is none or it was not allowed. */
  ask: Ask | null;
  /** What the worker says changed, as it wrote it. Not yet checked against the dream: see `applyDream`. */
  update: DreamUpdate | null;
  /** Set when a block was there and could not be used. The earlier state is then kept and the text is shown whole. */
  problem: string | null;
}

const BLOCK = /^[ \t]*```dream[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/gm;

/**
 * Takes the `dream` block and the `ask` block out of a worker's message. Only the last of each counts, because a turn ends with one
 * question. Nothing here throws: a block that is not valid JSON of a known shape is a problem, the earlier state stays and the message
 * is shown as plain text.
 */
export function parseDream(message: string): ParsedDream {
  const blocks = [...message.matchAll(BLOCK)];
  const last = blocks[blocks.length - 1];
  let rest = message;
  let update: DreamUpdate | null = null;
  const problems: string[] = [];
  if (last && last.index !== undefined) {
    rest = `${message.slice(0, last.index)}${message.slice(last.index + last[0].length)}`;
    try {
      const parsed = DreamUpdateSchema.safeParse(JSON.parse(last[1] ?? ""));
      if (parsed.success) update = parsed.data;
      else problems.push("The dream update did not have the expected shape");
    } catch {
      problems.push("The dream update was not valid JSON");
    }
  }
  const asked = parseAsk(rest);
  if (asked.problem) problems.push(asked.problem);
  let ask = asked.ask;
  // The worker asks one question at a time in a form to click, and "approve" is a deck gate that means nothing here.
  if (ask?.type === "approve") {
    ask = null;
    problems.push("An approval question is not used here");
  }
  const text = asked.text.replace(/\n{3,}/g, "\n\n").trim();
  return { text, ask, update, problem: problems.length > 0 ? problems.join(". ") : null };
}

export interface AppliedDream {
  dream: DreamMeta;
  /** The question to show, after the rules: it can be dropped when it repeats a covered topic or when the dream is ready. */
  ask: Ask | null;
  /** What was clamped, dropped or ignored, in words for a person. Empty when the update was taken as it came. */
  notes: string[];
}

/**
 * Checks a worker's update against the dream and applies what is allowed. The model is untrusted and a turn cannot be repaired by
 * asking again, so the rules clamp or drop instead of refusing:
 * - topics that are not one of the seven are dropped
 * - `covered` needs evidence: the topic was asked about, or the update fills in its part of the brief
 * - a question about a topic that is covered is dropped, unless the same update reopens it
 * - the dream is only ready when no topic is open, and a ready dream has no question
 * - a verdict without reasons is not taken
 */
export function applyDream(prev: DreamMeta, parsed: ParsedDream): AppliedDream {
  const { update } = parsed;
  const notes: string[] = [];
  let ask = parsed.ask;
  if (update === null) return { dream: prev, ask, notes };

  const brief: DreamBrief = { ...prev.brief };
  for (const [key, value] of Object.entries(update.brief ?? {})) {
    if (value === undefined) continue;
    (brief as Record<string, unknown>)[key] = value;
  }

  const coverage: CoverageMap = { ...prev.coverage };
  const asked = [...prev.asked];
  const topic = update.topic !== undefined && isDreamTopic(update.topic) ? update.topic : null;
  if (update.topic !== undefined && topic === null) notes.push(`Unknown topic "${update.topic.slice(0, 40)}" ignored`);
  if (ask !== null && topic !== null) asked.push(topic);

  for (const [name, state] of Object.entries(update.coverage ?? {})) {
    if (!isDreamTopic(name) || !(COVERAGE_STATES as readonly string[]).includes(state)) {
      notes.push(`Coverage for "${name.slice(0, 40)}" ignored`);
      continue;
    }
    const next = state as Coverage;
    if (next === "covered" && !asked.includes(name) && brief[name] === "") {
      notes.push(`"${name}" was marked covered without being asked or written down, so it stays ${coverage[name]}`);
      continue;
    }
    coverage[name] = next;
  }

  if (ask !== null && topic !== null && coverage[topic] !== "open") {
    notes.push(`The question on "${topic}" was dropped: that topic is already ${coverage[topic]}`);
    ask = null;
  }

  let ready = update.ready ?? prev.ready;
  if (ready && DREAM_TOPICS.some((t) => coverage[t] === "open")) {
    ready = false;
    notes.push("Not ready: some topics are still open");
  }
  if (ready && ask !== null) ask = null;

  let feasibility = prev.feasibility;
  if (update.feasibility === null) feasibility = null;
  else if (update.feasibility !== undefined) {
    if (update.feasibility.reasons.length === 0) notes.push("The feasibility read had no reasons, so it was not taken");
    else feasibility = update.feasibility;
  }

  const title = brief.title !== "" ? brief.title : prev.title;
  return { dream: { ...prev, title, brief, coverage, asked, ready, feasibility }, ask, notes };
}
