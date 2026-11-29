import type { OrganizePreview, OrganizeResult, UndoResult } from "@factory/core";
import type { Listing } from "./folders-ui";

/** How organizing a folder is shown. Everything here is pure, so it can be tested without a browser. */

export const previewUrl = (folder: string): string => `/api/organize/preview?path=${encodeURIComponent(folder)}`;

/**
 * Whether the folder browser offers to organize the folder that is open. The server decides for real, and says why when it refuses,
 * but there is no point in offering it for the home folder, the top of the disk, or a folder that is a git repository's history.
 */
export function canOrganizeFolder(listing: Pick<Listing, "path" | "home" | "parent" | "bare">): boolean {
  return listing.parent !== null && listing.path !== listing.home && !listing.bare;
}

export interface CategoryRow {
  folder: string;
  count: number;
  /** A few of the files that go there. */
  examples: string[];
  /** How many more go there than are named. */
  more: number;
}

const EXAMPLES = 3;

/** One row for each folder the files would go into: the one with the most files first, and then by name. */
export function categoryRows(preview: Pick<OrganizePreview, "moves" | "counts">): CategoryRow[] {
  const names = (to: string) => to.split("/").slice(0, -1).pop() ?? "";
  const byFolder = new Map<string, string[]>();
  for (const m of preview.moves) {
    const folder = names(m.to);
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), m.from]);
  }
  return [...byFolder.entries()]
    .map(([folder, files]) => ({ folder, count: files.length, examples: files.slice(0, EXAMPLES), more: Math.max(0, files.length - EXAMPLES) }))
    .sort((a, b) => b.count - a.count || (a.folder < b.folder ? -1 : 1));
}

/** In words, why there is nothing to confirm, or null when there is a list of files to move. */
export function previewProblem(preview: Pick<OrganizePreview, "blocked" | "tooMany" | "limit" | "moves">): string | null {
  if (preview.blocked !== null) return preview.blocked;
  if (preview.tooMany) return `This folder has more than ${preview.limit} files. Open a smaller folder.`;
  if (preview.moves.length === 0) return "There is nothing to move here. Every file is either already in a folder of its kind, or one that is left alone.";
  return null;
}

/** The move button needs a list of files, and the person's yes. */
export const canMove = (preview: OrganizePreview | null, understood: boolean): boolean => preview !== null && previewProblem(preview) === null && understood;

const files = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;

export function movedText(result: Pick<OrganizeResult, "moved" | "total" | "failure">): string {
  if (result.failure !== null) return `Moved ${result.moved} of ${files(result.total)}, then stopped at ${result.failure.path}: ${result.failure.message}. What was moved can be put back.`;
  return `Moved ${files(result.moved)}.`;
}

export function undoText(result: Pick<UndoResult, "restored" | "skipped">): string {
  const base = `Put back ${files(result.restored)}.`;
  return result.skipped.length === 0 ? base : `${base} ${files(result.skipped.length)} left where ${result.skipped.length === 1 ? "it is" : "they are"}: ${result.skipped[0]?.path} (${result.skipped[0]?.reason.toLowerCase()}).`;
}
