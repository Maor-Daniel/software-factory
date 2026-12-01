import type { Ask, AskOption, BrandRole, BrandState, DeckFile, DeckMeta, DeckStage, DeckState, Gate } from "@factory/core";

export const STAGES: { id: DeckStage; label: string; hint: string }[] = [
  { id: "company", label: "Company", hint: "Who the deck is for" },
  { id: "brand", label: "Brand book", hint: "Colours, fonts and logo from the site" },
  { id: "template", label: "Template", hint: "The full deck, in the brand" },
  { id: "plan", label: "Slide plan", hint: "The slides in order, with their sources" },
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

/** A row that scrolls sideways: where it is on the screen, how wide its visible part is, and how far it is scrolled. */
export interface ScrollRow {
  left: number;
  width: number;
  scrollLeft: number;
  scrollWidth: number;
}

/** How far to scroll a sideways row so that one item sits in its middle. The first and last items stop at the edges, and a row that fits does not move. */
export function centeredScrollLeft(row: ScrollRow, item: { left: number; width: number }): number {
  const furthest = Math.max(0, row.scrollWidth - row.width);
  const wanted = row.scrollLeft + (item.left - row.left) - (row.width - item.width) / 2;
  return Math.min(furthest, Math.max(0, Math.round(wanted)));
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
    ...(deck.plan_approved === undefined ? [] : [{ label: "Slide plan", value: deck.plan_approved ? "Approved" : "Waiting for your approval" }]),
    { label: "Documents", value: (deck.documents?.length ?? 0) === 0 ? "None chosen" : `${deck.documents?.length} chosen` },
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

// ---- The brand editor ----

export const BRAND_ROLES: { id: BrandRole; label: string; hint: string }[] = [
  { id: "primary", label: "Primary", hint: "Bars, table headers, the closing slide" },
  { id: "secondary", label: "Secondary", hint: "Markers and the current station" },
  { id: "accent", label: "Accent", hint: "Optional: the secondary colour is used when empty" },
  { id: "ink", label: "Ink", hint: "Text. It must read on the paper" },
  { id: "paper", label: "Paper", hint: "The slide background" },
  { id: "muted", label: "Muted", hint: "Quiet text and lines" },
];

/** What the person has changed and not applied yet. A key that is missing is a value they left alone. */
export interface BrandDraft {
  /** The colour as typed, so a half-typed value stays on screen while the field says what is wrong with it. */
  roles: Partial<Record<BrandRole, string>>;
  logoClient?: string;
  logoClientOnDark?: string;
  hero?: string;
  fontHeading?: string;
  fontBody?: string;
  tagline?: string;
}
export const EMPTY_DRAFT: BrandDraft = { roles: {} };

/** `#abc` and `#AABBCC` both become `#aabbcc`. Null for anything that is not a hex colour. */
export function normalizeHex(value: string): string | null {
  const v = value.trim();
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(v)) return null;
  const h = v.slice(1).toLowerCase();
  return `#${h.length === 3 ? [...h].map((c) => c + c).join("") : h}`;
}

/** What is wrong with a typed colour, in words, or null when it is fine. Only the accent may be empty. */
export function hexProblem(role: BrandRole, value: string): string | null {
  if (value.trim() === "") return role === "accent" ? null : `${role[0]?.toUpperCase()}${role.slice(1)} needs a colour`;
  return normalizeHex(value) === null ? "Use a colour like #1a2b3c" : null;
}

function luminance(hex: string): number {
  const lin = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (lin[0] as number) + 0.7152 * (lin[1] as number) + 0.0722 * (lin[2] as number);
}

export function contrastRatio(a: string, b: string): number | null {
  const x = normalizeHex(a);
  const y = normalizeHex(b);
  if (x === null || y === null) return null;
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p) as [number, number];
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

export const MIN_CONTRAST = 4.5;

/** The colours as they would be after Apply: the typed value where it is a colour, and what is saved where it is not. */
export function effectiveRoles(brand: BrandState, draft: BrandDraft): Record<BrandRole, string | null> {
  const out = { ...brand.roles };
  for (const r of Object.keys(draft.roles) as BrandRole[]) {
    const typed = draft.roles[r] ?? "";
    if (typed.trim() === "" && r === "accent") out.accent = null;
    else out[r] = normalizeHex(typed) ?? brand.roles[r];
  }
  return out;
}

export interface ContrastNote {
  level: "ok" | "warn" | "unknown";
  text: string;
}

export function contrastNote(roles: Record<BrandRole, string | null>): ContrastNote {
  const ratio = roles.ink !== null && roles.paper !== null ? contrastRatio(roles.ink, roles.paper) : null;
  if (ratio === null) return { level: "unknown", text: "Contrast is measured once ink and paper are both colours" };
  if (ratio < MIN_CONTRAST) return { level: "warn", text: `Ink on paper has a contrast of ${ratio}:1. Under ${MIN_CONTRAST}:1 the text is hard to read, but you can still apply it` };
  return { level: "ok", text: `Ink on paper has a contrast of ${ratio}:1. That reads well` };
}

/** Every reason Apply must stay off. Low contrast is not one of them: that is a warning. */
export function draftProblems(draft: BrandDraft): string[] {
  const out: string[] = [];
  for (const r of Object.keys(draft.roles) as BrandRole[]) {
    const p = hexProblem(r, draft.roles[r] ?? "");
    if (p !== null) out.push(p);
  }
  if (draft.tagline !== undefined && /[–—]/.test(draft.tagline)) out.push("The tagline cannot have a long dash. Use a plain dash");
  return out;
}

export interface BrandBody {
  roles?: Partial<Record<BrandRole, string | null>>;
  logoClient?: string;
  logoClientOnDark?: string;
  hero?: string;
  fontHeading?: string;
  fontBody?: string;
  tagline?: string | null;
  resetTemplate?: boolean;
}

/** What to send for a draft: only what differs from the saved brand, so a value put back as it was is not sent as a change. Null when nothing changed. */
export function selectionFor(brand: BrandState, draft: BrandDraft): BrandBody | null {
  const body: BrandBody = {};
  const roles: Partial<Record<BrandRole, string | null>> = {};
  for (const r of Object.keys(draft.roles) as BrandRole[]) {
    const typed = draft.roles[r] ?? "";
    const next = typed.trim() === "" ? null : normalizeHex(typed);
    if (next !== brand.roles[r] && (next !== null || r === "accent")) roles[r] = next;
  }
  if (Object.keys(roles).length > 0) body.roles = roles;
  for (const key of ["logoClient", "logoClientOnDark", "hero", "fontHeading", "fontBody"] as const) if (draft[key] !== undefined) body[key] = draft[key];
  if (draft.tagline !== undefined) {
    const next = draft.tagline.trim() === "" ? null : draft.tagline.trim();
    if (next !== brand.tagline) body.tagline = next;
  }
  return Object.keys(body).length === 0 ? null : body;
}

/** Whether the person has touched anything at all, so leaving the page can ask first. */
export function draftIsEmpty(draft: BrandDraft): boolean {
  const { roles, ...rest } = draft;
  return Object.keys(roles).length === 0 && Object.values(rest).every((v) => v === undefined);
}

/** Whether Apply has anything to do, and whether it may. */
export function applyState(brand: BrandState, draft: BrandDraft): { changed: boolean; problems: string[]; canApply: boolean } {
  const problems = draftProblems(draft);
  const changed = selectionFor(brand, draft) !== null;
  return { changed, problems, canApply: changed && problems.length === 0 };
}

export function candidatePath(deckId: string, id: string): string {
  return `/api/presentations/${encodeURIComponent(deckId)}/brand/candidates/${id.split("/").map(encodeURIComponent).join("/")}`;
}

/** The label of a font option. A family with no file on the machine falls back to a common font for the letters, and the label says so. */
export function fontLabel(family: string | null, hasFile: boolean): string {
  if (family === null) return "None set";
  return hasFile ? family : `${family} (no file - fallback)`;
}

/** A readable colour for text on a swatch, so the label on a chip never disappears into it. */
export function readableOn(hex: string): "#000000" | "#ffffff" {
  const h = normalizeHex(hex) ?? "#ffffff";
  return (contrastRatio(h, "#000000") ?? 0) >= (contrastRatio(h, "#ffffff") ?? 0) ? "#000000" : "#ffffff";
}

// ---- Working ----

/** How long the worker has been at it, as a person reads it: `42s`, `3m 05s`, `1h 02m`. Never negative, so a clock that is a bit off shows `0s`. */
export function elapsedLabel(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
  return `${sec}s`;
}

/** The line next to the spinner: what is going on right now, in words. */
export function workingLine(activity: string | null, label: (tool: string) => string): string {
  return activity === null ? "Working" : `Working: ${label(activity).toLowerCase()}`;
}

/** The decks the list says are working, by id. */
export function workingIds(working: Record<string, unknown> | undefined): string[] {
  return Object.keys(working ?? {});
}

export interface ReviewSlide {
  id: string;
  title: string;
}

export interface ReviewState {
  index: number;
  total: number;
  grid: boolean;
  flat: boolean;
  /** Present on the first message and when the frame is asked to say hello again. */
  slides?: ReviewSlide[];
}

const clean = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/**
 * What the deck frame says, checked. The frame runs the worker's own page, so a message from it is data and nothing more: anything that
 * is not exactly the shape the bridge sends is dropped, and the counts and texts are bounded.
 */
export function parseDeckMessage(data: unknown): ReviewState | null {
  if (typeof data !== "object" || data === null) return null;
  const m = data as Record<string, unknown>;
  if (m.factory !== "deck") return null;
  const total = m.total;
  const index = m.index;
  if (typeof total !== "number" || typeof index !== "number" || !Number.isInteger(total) || !Number.isInteger(index) || total < 0 || total > 500 || index < 0) return null;
  const out: ReviewState = { index: total === 0 ? 0 : Math.min(index, total - 1), total, grid: m.grid === true, flat: m.flat === true };
  if (Array.isArray(m.slides)) {
    out.slides = m.slides.slice(0, 500).map((s, k) => {
      const o = (typeof s === "object" && s !== null ? s : {}) as Record<string, unknown>;
      return { id: clean(o.id, 80) || String(k + 1), title: clean(o.title, 140) };
    });
  }
  return out;
}

export const clampSlide = (n: number, total: number): number => (total <= 0 ? 0 : Math.max(0, Math.min(total - 1, n)));

/** The start of a message that asks for a change on one slide, in the form the worker's round protocol uses: its ids, not numbers. */
export const slideChangePrefix = (id: string): string => `On slide ${id}: `;

/** The label of a slide in the filmstrip: its place, its id when that says more, and its title. */
export function slideLabel(slide: ReviewSlide, index: number): string {
  const place = String(index + 1);
  const named = slide.id === place ? "" : slide.id;
  return [place, named, slide.title].filter((p) => p !== "").join(" - ");
}

/** The name of a draft in the version switcher: `v2.1` for `drafts/deck-v2.1.html`, and the final deck as itself. */
export function versionLabel(rel: string): string {
  return /deck-(v[\d.]+)\.html$/.exec(rel)?.[1] ?? (rel === "final/deck.html" ? "Final" : rel);
}

export interface Need {
  id: string;
  text: string;
}

const GATE_WORDS: Record<Gate, string> = { brand: "the brand book", template: "the template", plan: "the slide plan" };

/**
 * What the worker is waiting on the person for, in the order to look at it: an open question or gate first, then the slide plan when it is
 * ready, then the documents when none are chosen. Nothing is asked while the worker is busy, because there is nothing to do yet.
 */
export function needsFromYou(deck: DeckMeta, state: DeckState, ask: Ask | null, busy: boolean): Need[] {
  if (busy) return [];
  const out: Need[] = [];
  if (ask?.type === "approve") out.push({ id: `gate-${ask.gate}`, text: `Approve ${GATE_WORDS[ask.gate]}, or ask for changes` });
  else if (ask?.type === "documents") out.push({ id: "documents-ask", text: "Choose the documents the deck may draw on, or skip them" });
  else if (ask) out.push({ id: "question", text: "Answer the worker's question" });
  if (state.stage === "plan" && ask?.type !== "approve") out.push({ id: "plan", text: "The slide plan is ready for your approval" });
  if (deck.conversation !== null && state.stage !== "company" && (deck.documents?.length ?? 0) === 0 && ask?.type !== "documents") out.push({ id: "documents", text: "No documents chosen yet. This is optional: without them the worker uses only what you say" });
  return out;
}
