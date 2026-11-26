import type { FolderEntry, FolderListing } from "@factory/core";

/** What GET /api/folders answers with. */
export type Listing = FolderListing & { home: string };

/** The address that lists a folder. An empty path asks for the home folder. */
export function foldersUrl(folder: string, showHidden: boolean): string {
  const query = new URLSearchParams();
  if (folder !== "") query.set("path", folder);
  if (showHidden) query.set("hidden", "1");
  const text = query.toString();
  return text === "" ? "/api/folders" : `/api/folders?${text}`;
}

/** The path of a folder inside another one. */
export const childPath = (parent: string, name: string): string => (parent.endsWith("/") ? `${parent}${name}` : `${parent}/${name}`);

export interface Crumb {
  label: string;
  path: string;
}

/** "/Users/me/code" as the top of the disk and then one step for each folder, each with the path that leads to it. */
export function crumbs(path: string): Crumb[] {
  const out: Crumb[] = [{ label: "/", path: "/" }];
  let at = "";
  for (const part of path.split("/")) {
    if (part === "") continue;
    at = `${at}/${part}`;
    out.push({ label: part, path: at });
  }
  return out;
}

/** The folders whose names contain what was typed, whatever the capital letters. Nothing typed keeps them all. */
export function filterFolders(folders: FolderEntry[], text: string): FolderEntry[] {
  const needle = text.trim().toLowerCase();
  return needle === "" ? folders : folders.filter((f) => f.name.toLowerCase().includes(needle));
}

/** A list this long is worth a filter box. */
export const FILTER_FROM = 8;

/** One line about what is listed: how many folders, and what was left out. */
export function summary(shown: number, listing: Pick<Listing, "folders" | "hiddenCount" | "truncated">, filter: string): string {
  const total = listing.folders.length;
  const parts: string[] = [];
  if (filter.trim() !== "") parts.push(`${shown} of ${total} ${total === 1 ? "folder" : "folders"} match`);
  else parts.push(total === 0 ? "No folders here" : `${total} ${total === 1 ? "folder" : "folders"}`);
  if (listing.truncated) parts.push("That is only the start of a long list, so type the path to go further");
  if (listing.hiddenCount > 0) parts.push(`${listing.hiddenCount} hidden ${listing.hiddenCount === 1 ? "folder is" : "folders are"} not shown`);
  return `${parts.join(". ")}.`;
}
