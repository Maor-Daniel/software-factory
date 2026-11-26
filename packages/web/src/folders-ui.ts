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

/** The last step of a path: the name of the folder. */
export const folderName = (path: string): string => path.split("/").filter((part) => part !== "").pop() ?? "/";

export interface Footer {
  /** What to tell the person about the folder they are in. A command is between backticks. */
  text: string;
  /** The folder can be used as it is. */
  useIt: boolean;
  /** The git checkout that holds this folder, when it is inside one: the thing to open instead. */
  checkout: string | null;
  /** The folder is in no git repository, so it can be put under git from here. */
  makeRepo: boolean;
}

/**
 * What the folder browser says about the folder that is open, and what can be done with it.
 * A folder that cannot be a project says why, because a button that is only greyed out explains nothing.
 */
export function footerFor(listing: Pick<Listing, "git" | "repo" | "folders" | "bare">): Footer {
  if (listing.bare) {
    return { text: "This folder is a bare git repository. It holds the history of a project and no files to build in. Clone it with `git clone` into a new folder, and use the clone.", useIt: false, checkout: null, makeRepo: false };
  }
  if (listing.git) return { text: "This folder is a git checkout.", useIt: true, checkout: null, makeRepo: false };
  if (listing.repo !== null) {
    return { text: `This folder is inside the git checkout ${folderName(listing.repo)}, not a checkout of its own.`, useIt: false, checkout: listing.repo, makeRepo: false };
  }
  if (listing.folders.some((f) => f.git)) {
    return { text: "This folder is not a git repository. Select one of the checkouts in the list, or open a folder.", useIt: false, checkout: null, makeRepo: false };
  }
  return {
    text: "This folder is not a git repository, so it cannot be a project yet. To make it one, run `git init` in it, make a first commit and add a remote.",
    useIt: false,
    checkout: null,
    makeRepo: true,
  };
}
