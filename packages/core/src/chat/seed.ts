import type { FactoryChatMessage } from "./types";

/** The most messages, and the most characters, of the stored transcript that a fresh session is started with. */
export const SEED_MAX_MESSAGES = 40;
export const SEED_MAX_CHARS = 30_000;

/**
 * The stored conversation as text, for a Claude session that has lost its own memory of it (Claude Code cleans old sessions). It keeps the
 * latest messages that fit, and says so when earlier ones were left out. Only the words are here: tool results are not stored.
 */
export function buildSeed(messages: FactoryChatMessage[]): string {
  const picked: string[] = [];
  let size = 0;
  for (let i = messages.length - 1; i >= 0 && picked.length < SEED_MAX_MESSAGES; i--) {
    const m = messages[i] as FactoryChatMessage;
    const line = `${m.role === "user" ? "Person" : "You"}: ${m.text}`;
    const room = SEED_MAX_CHARS - size;
    if (room <= 0) break;
    picked.unshift(line.length > room ? `${line.slice(0, room)} [cut]` : line);
    size += line.length;
  }
  if (picked.length === 0) return "";
  const left = messages.length - picked.length;
  return [
    "This conversation was started earlier, and your own record of it is gone. Here is the saved transcript, the words only, so you can carry on. You do not have the results of any tools you used then.",
    ...(left > 0 ? [`(${left} earlier message${left === 1 ? " is" : "s are"} not shown.)`] : []),
    "--- saved transcript ---",
    ...picked,
    "--- end of saved transcript ---",
  ].join("\n");
}

/** What a continued turn says: the transcript, then the person's new message. */
export function seededPrompt(messages: FactoryChatMessage[], prompt: string): string {
  const seed = buildSeed(messages);
  return seed === "" ? prompt : `${seed}\n\nThe person now says:\n${prompt}`;
}
