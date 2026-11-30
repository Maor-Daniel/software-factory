import type { DocumentCandidate, DocumentPick } from "@factory/core";

/** A chosen document is told apart by its entry and the file in it. */
export const pickKey = (p: DocumentPick): string => `${p.ref}\0${p.path ?? ""}`;

export const isPicked = (picks: DocumentPick[], p: DocumentPick): boolean => picks.some((x) => pickKey(x) === pickKey(p));

export function togglePick(picks: DocumentPick[], p: DocumentPick): DocumentPick[] {
  return isPicked(picks, p) ? picks.filter((x) => pickKey(x) !== pickKey(p)) : [...picks, p];
}

/** The files an entry offers as picks: its listed files, or the entry itself when it is one file. */
export function picksOf(c: DocumentCandidate): DocumentPick[] {
  return c.tree ? c.files.map((f) => ({ ref: c.ref, path: f.path })) : [{ ref: c.ref }];
}

/** Takes all of an entry's files, or when every one is taken already, none of them. */
export function toggleEntry(picks: DocumentPick[], c: DocumentCandidate): DocumentPick[] {
  const all = picksOf(c);
  const allTaken = all.every((p) => isPicked(picks, p));
  return allTaken ? picks.filter((x) => !all.some((p) => pickKey(p) === pickKey(x))) : [...picks, ...all.filter((p) => !isPicked(picks, p))];
}

export interface PickedRow {
  pick: DocumentPick;
  title: string;
  name: string;
  bytes: number;
}

/** What the tray lists: each chosen file with its entry's title and its size. A choice the library no longer offers keeps its path and a size of zero. */
export function pickedRows(picks: DocumentPick[], candidates: DocumentCandidate[]): PickedRow[] {
  const byRef = new Map(candidates.map((c) => [c.ref, c]));
  return picks.map((pick) => {
    const c = byRef.get(pick.ref);
    const f = c?.files.find((x) => x.path === (pick.path ?? ""));
    return { pick, title: c?.title ?? pick.ref, name: pick.path ?? f?.name ?? "", bytes: f?.bytes ?? 0 };
  });
}

export function pickedTotals(picks: DocumentPick[], candidates: DocumentCandidate[]): { count: number; bytes: number } {
  return { count: picks.length, bytes: pickedRows(picks, candidates).reduce((n, r) => n + r.bytes, 0) };
}

/** What the person says to the worker after choosing: their own choice in words, so the conversation shows what was picked. */
export function pickedSummary(picks: DocumentPick[], candidates: DocumentCandidate[]): string {
  if (picks.length === 0) return "I chose no documents for this deck. Use only what I tell you.";
  const rows = pickedRows(picks, candidates).map((r) => `- ${r.title}${r.name === "" ? "" : ` / ${r.name}`}`);
  return `I chose these documents for the deck. They are in sources/documents:\n${rows.join("\n")}`;
}

/** The documents are optional, and the deck says so while none are chosen: the nudge shows once the worker has started. */
export function needsDocuments(deck: { documents?: DocumentPick[] | undefined; conversation: string | null }, stage: string): boolean {
  return deck.conversation !== null && stage !== "company" && (deck.documents?.length ?? 0) === 0;
}
