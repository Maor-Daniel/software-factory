import type { DocumentPick, Plan, PlanSlide } from "@factory/core";

export interface Station {
  name: string;
  slides: { slide: PlanSlide; index: number }[];
}

/** The journey map's stations, in the order the chapters first appear in the plan. A slide with no chapter goes to the last, unnamed station. */
export function stationsOf(slides: PlanSlide[]): Station[] {
  const out: Station[] = [];
  const unplaced: Station = { name: "", slides: [] };
  slides.forEach((slide, index) => {
    if (slide.chapter === "") return void unplaced.slides.push({ slide, index });
    let station = out.find((s) => s.name === slide.chapter);
    if (!station) out.push((station = { name: slide.chapter, slides: [] }));
    station.slides.push({ slide, index });
  });
  return unplaced.slides.length > 0 ? [...out, unplaced] : out;
}

/** Moves a slide one place up or down among the slides of its own station: the order of the stations stays as the worker made it. */
export function moveWithinStation(slides: PlanSlide[], id: string, dir: -1 | 1): PlanSlide[] {
  const at = slides.findIndex((s) => s.id === id);
  if (at === -1) return slides;
  const chapter = (slides[at] as PlanSlide).chapter;
  let to = at + dir;
  while (to >= 0 && to < slides.length && (slides[to] as PlanSlide).chapter !== chapter) to += dir;
  if (to < 0 || to >= slides.length) return slides;
  const next = [...slides];
  [next[at], next[to]] = [next[to] as PlanSlide, next[at] as PlanSlide];
  return next;
}

export const toggleIncluded = (slides: PlanSlide[], id: string): PlanSlide[] => slides.map((s) => (s.id === id ? { ...s, included: !s.included } : s));

/** What goes back to the server: the order, and the slides that are out. Nothing else of a slide can be changed from here. */
export function editsFor(slides: PlanSlide[]): { order: string[]; excluded: string[] } {
  return { order: slides.map((s) => s.id), excluded: slides.filter((s) => !s.included).map((s) => s.id) };
}

export function planChanged(saved: Plan, now: PlanSlide[]): boolean {
  const a = editsFor(saved.slides);
  const b = editsFor(now);
  return a.order.join("\0") !== b.order.join("\0") || a.excluded.join("\0") !== b.excluded.join("\0");
}

export type SourceState = "document" | "missing" | "other";

const DOC_ROOT = "sources/documents/";

/** A source is a chosen document when the person chose that file, missing when it points into the documents folder at something that was not chosen, and a plain note otherwise. */
export function sourceState(source: string, picks: DocumentPick[]): SourceState {
  if (!source.startsWith(DOC_ROOT)) return "other";
  return picks.some((p) => source.startsWith(`${DOC_ROOT}${p.ref}/`) && (p.path === undefined || source === `${DOC_ROOT}${p.ref}/${p.path}`)) ? "document" : "missing";
}

/** The part of a source a person recognises: the file name, or the words as they are. */
export function sourceLabel(source: string): string {
  return source.startsWith(DOC_ROOT) ? (source.split("/").pop() ?? source) : source;
}

export interface PlanStats {
  total: number;
  included: number;
  unsourced: number;
  missing: number;
}

export function planStats(slides: PlanSlide[], picks: DocumentPick[]): PlanStats {
  const live = slides.filter((s) => s.included);
  return {
    total: slides.length,
    included: live.length,
    unsourced: live.filter((s) => s.sources.length === 0).length,
    missing: live.filter((s) => s.sources.some((x) => sourceState(x, picks) === "missing")).length,
  };
}
