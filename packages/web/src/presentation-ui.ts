import type { Ask, AskOption, DeckFile, DeckMeta, DeckStage, DeckState, Gate } from "@factory/core";

export const STAGES: { id: DeckStage; label: string; hint: string }[] = [
  { id: "company", label: "Company", hint: "Who the deck is for" },
  { id: "brand", label: "Brand book", hint: "Colours, fonts and logo from the site" },
  { id: "template", label: "Template", hint: "The full deck, in the brand" },
  { id: "content", label: "Content rounds", hint: "Slide by slide, with checks" },
];

export interface StepView {
  id: DeckStage;
  label: string;
  hint: string;
  state: "done" | "current" | "todo";
}

/** The stepper: everything before the stage the deck is in is done. */
export function stepsFor(stage: DeckStage): StepView[] {
  const at = STAGES.findIndex((s) => s.id === stage);
  return STAGES.map((s, i) => ({ ...s, state: i < at ? "done" : i === at ? "current" : "todo" }));
}

/** What a person sees while a message is still arriving: everything before an `ask` block starts, so a half-written one never flashes by. */
export function visibleText(partial: string): string {
  const at = partial.search(/^[ \t]*```ask\b/m);
  return (at === -1 ? partial : partial.slice(0, at)).trimEnd();
}

export function optionsOf(ask: Ask): AskOption[] {
  if (ask.type !== "single" && ask.type !== "multi") return [];
  return ask.options.map((o) => (typeof o === "string" ? { label: o } : o));
}

export interface TurnBody {
  prompt?: string;
  approve?: Gate;
  changes?: Gate;
}

export type Answer = { picked: string[]; other: string } | { text: string } | { approve: true } | { changes: string };

/**
 * What to send for an answer, and what to show as the person's message. Null while the answer is not complete, so the button stays off.
 * An approval also names the gate, so the factory records it. The words shown are the person's own, never a made-up summary.
 */
export function answerFor(ask: Ask, answer: Answer): { body: TurnBody; shown: string } | null {
  if (ask.type === "approve") {
    if ("approve" in answer) return { body: { approve: ask.gate }, shown: "Approved" };
    if ("changes" in answer && answer.changes.trim() !== "") return { body: { changes: ask.gate, prompt: answer.changes.trim() }, shown: answer.changes.trim() };
    return null;
  }
  if (ask.type === "text") {
    if (!("text" in answer) || answer.text.trim() === "") return null;
    return { body: { prompt: answer.text.trim() }, shown: answer.text.trim() };
  }
  if (!("picked" in answer)) return null;
  const parts = [...answer.picked, ...(answer.other.trim() === "" ? [] : [answer.other.trim()])];
  if (parts.length === 0) return null;
  const text = ask.type === "single" ? (parts[parts.length - 1] as string) : parts.join(", ");
  return { body: { prompt: text }, shown: text };
}

export interface Previews {
  deck: DeckFile | null;
  brandBook: DeckFile | null;
  sheet: DeckFile | null;
  versions: string[];
}

const BRAND_ORDER = [".png", ".html", ".pdf"];

export function previewsFor(state: DeckState): Previews {
  const newest = (kind: DeckFile["kind"]) => state.files.find((f) => f.kind === kind) ?? null;
  const books = state.files.filter((f) => f.kind === "brand-book").sort((a, b) => BRAND_ORDER.indexOf(extOf(a.path)) - BRAND_ORDER.indexOf(extOf(b.path)));
  return { deck: newest("deck"), brandBook: books[0] ?? null, sheet: newest("contact-sheet"), versions: state.versions };
}

export const extOf = (p: string): string => (/\.[^./]+$/.exec(p)?.[0] ?? "").toLowerCase();

export function filePath(deckId: string, rel: string): string {
  return `/api/presentations/${encodeURIComponent(deckId)}/files/${rel.split("/").map(encodeURIComponent).join("/")}`;
}

export function deckFacts(deck: DeckMeta, state: DeckState): { label: string; value: string }[] {
  const latest = state.versions[state.versions.length - 1];
  return [
    { label: "Company", value: deck.company },
    { label: "Website", value: deck.website === "" ? "Not given" : deck.website },
    { label: "Meeting", value: deck.meeting === "" ? "Not given" : deck.meeting },
    { label: "Date", value: deck.date === "" ? "Not given" : deck.date },
    { label: "Language", value: deck.language === "he" ? "Hebrew" : "English" },
    { label: "Brand book", value: deck.brand_approved ? "Approved" : "Waiting for your approval" },
    { label: "Template", value: deck.template_approved ? "Approved" : "Not approved yet" },
    { label: "Version", value: latest ? (/deck-(v[\d.]+)\.html$/.exec(latest)?.[1] ?? latest) : "None yet" },
  ];
}

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
}

/** A line diff between the default prompt and the saved one. Plain longest-common-subsequence: prompts are short. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const table: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) out.push({ kind: "same", text: a[i++] as string }), j++;
    else if (table[i + 1]![j]! >= table[i]![j + 1]!) out.push({ kind: "del", text: a[i++] as string });
    else out.push({ kind: "add", text: b[j++] as string });
  }
  while (i < a.length) out.push({ kind: "del", text: a[i++] as string });
  while (j < b.length) out.push({ kind: "add", text: b[j++] as string });
  return out;
}

/** When a backup was made, from its file name. */
export function backupLabel(id: string): string {
  const m = /^SKILL-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(id);
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]} UTC` : id;
}
