import { createHash } from "node:crypto";

export interface ScreenOption {
  /** What the option says on the screen, without a leading number. */
  label: string;
  /** The option the highlight is on right now. */
  selected: boolean;
}

/** A Claude Code selection dialog, read off a worker's terminal. */
export interface ScreenDialog {
  /** Names this dialog by what it asks and offers, not by where the highlight is, so an answer can tell whether the screen is still the one that was shown. */
  id: string;
  /** What the dialog says above its options. It is the worker's own screen, so it is only ever shown as text. */
  text: string;
  options: ScreenOption[];
}

/** The key hint every Claude Code selection dialog ends with. */
const FOOTER = /\b(?:Enter to (?:confirm|select|continue)|Esc to cancel)\b/i;
/** A line drawn across the screen, which Claude Code puts above a dialog. */
const RULE = /^[\s─━]{8,}$/;
/** The pointer on the highlighted option. */
const SELECTED = /^(\s*)❯\s+(\S.*)$/;

const MAX_OPTIONS = 9;
const MAX_TEXT_LINES = 30;
const MAX_TEXT_CHARS = 4000;
/** Only the end of the screen can hold the footer, so words in the conversation above it do not count. */
const FOOTER_WITHIN = 2;

const indentOf = (line: string): number => line.length - line.trimStart().length;
const labelOf = (text: string): string => text.trim().replace(/^\d+\.\s+/, "");

/**
 * Reads a worker's terminal and says whether it is stopped at one of Claude Code's selection dialogs, such as "Do you trust this folder?".
 * It reads only a dialog it can read with certainty: a key hint at the very end of the screen, and a block of options just above it with
 * exactly one highlighted. Anything else, including a conversation that quotes such a dialog, is not a dialog and gives null.
 */
export function parseScreenDialog(screen: string): ScreenDialog | null {
  const lines = screen.replace(/\r/g, "").split("\n").map((l) => l.trimEnd());
  const line = (i: number): string => lines[i] ?? "";

  let footer = -1;
  for (let i = lines.length - 1, seen = 0; i >= 0 && seen < FOOTER_WITHIN; i--) {
    if (line(i).trim() === "") continue;
    seen++;
    if (FOOTER.test(line(i))) {
      footer = i;
      break;
    }
  }
  if (footer < 0) return null;

  // The highlighted option, nearest to the footer.
  let at = -1;
  for (let i = footer - 1; i >= 0; i--) {
    if (SELECTED.test(line(i))) {
      at = i;
      break;
    }
  }
  if (at < 0) return null;
  const selectedMatch = SELECTED.exec(line(at));
  if (!selectedMatch) return null;
  const textColumn = line(at).length - (selectedMatch[2] ?? "").length;

  // Every other line of the block sits in the same column. Anything else between the highlight and the footer is not a layout this reads.
  const options: ScreenOption[] = [{ label: labelOf(selectedMatch[2] ?? ""), selected: true }];

  let first = at;
  for (let i = at - 1; i >= 0; i--) {
    if (line(i).trim() === "" || indentOf(line(i)) !== textColumn) break;
    options.unshift({ label: labelOf(line(i)), selected: false });
    first = i;
  }
  for (let i = at + 1; i < footer; i++) {
    if (line(i).trim() === "") continue;
    if (indentOf(line(i)) !== textColumn) return null;
    options.push({ label: labelOf(line(i)), selected: false });
  }

  if (options.length < 2 || options.length > MAX_OPTIONS) return null;
  if (new Set(options.map((o) => o.label)).size !== options.length) return null;

  // What it says: the lines above the options, back to the line drawn across the screen.
  const above: string[] = [];
  for (let i = first - 1; i >= 0 && above.length < MAX_TEXT_LINES; i--) {
    if (RULE.test(line(i))) break;
    above.unshift(line(i));
  }
  while (above.length > 0 && (above[0] ?? "").trim() === "") above.shift();
  while (above.length > 0 && (above[above.length - 1] ?? "").trim() === "") above.pop();
  const margin = Math.min(...above.filter((l) => l.trim() !== "").map(indentOf), Number.POSITIVE_INFINITY);
  const text = above
    .map((l) => (Number.isFinite(margin) ? l.slice(Math.min(margin, indentOf(l))) : l))
    .join("\n")
    .slice(0, MAX_TEXT_CHARS);

  const id = createHash("sha256")
    .update([text, ...options.map((o) => o.label)].join("\u0000"))
    .digest("hex")
    .slice(0, 12);
  return { id, text, options };
}
