import { type Ask, AskSchema, type AskOption } from "./types";

export interface ParsedAsk {
  /** The message without the block, for a person to read. */
  text: string;
  ask: Ask | null;
  /** Set when a block was there and could not be used. The person then sees the whole message as plain text and answers in the box. */
  problem: string | null;
}

const BLOCK = /^[ \t]*```ask[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/gm;

/**
 * Takes the question out of a worker's message. Only the last `ask` block counts, because a turn ends with one question.
 * Anything that is not valid JSON of a known shape is a problem rather than a crash: the message is shown whole and the person types back.
 */
export function parseAsk(message: string): ParsedAsk {
  const blocks = [...message.matchAll(BLOCK)];
  const last = blocks[blocks.length - 1];
  if (!last || last.index === undefined) return { text: message, ask: null, problem: null };
  const text = `${message.slice(0, last.index)}${message.slice(last.index + last[0].length)}`.replace(/\n{3,}/g, "\n\n").trim();
  let json: unknown;
  try {
    json = JSON.parse(last[1] ?? "");
  } catch {
    return { text: message, ask: null, problem: "The question was not valid JSON" };
  }
  const parsed = AskSchema.safeParse(json);
  if (!parsed.success) return { text: message, ask: null, problem: "The question did not have the expected shape" };
  return { text, ask: parsed.data, problem: null };
}

/** Options as labels with an optional description, whichever form the worker wrote them in. */
export function askOptions(ask: Ask): AskOption[] {
  if (ask.type !== "single" && ask.type !== "multi") return [];
  return ask.options.map((o) => (typeof o === "string" ? { label: o } : o));
}
