import type { CatalogFile, CatalogFolder, FileCatalog } from "@factory/core";

export type FileKind = CatalogFile["kind"];
export type SortKey = "name" | "size" | "kind";

export const KIND_LABEL: Record<FileKind, string> = {
  image: "Image",
  pdf: "PDF",
  video: "Video",
  text: "Text",
  table: "Table",
  json: "JSON",
};

/** A short mark for each kind, drawn in text so it needs no image. */
export const KIND_ICON: Record<FileKind, string> = {
  image: "▣",
  pdf: "▤",
  video: "▶",
  text: "≡",
  table: "▦",
  json: "{}",
};

export interface Filters {
  query: string;
  kinds: ReadonlySet<FileKind>;
  sort: SortKey;
}

export const NO_FILTERS: Filters = { query: "", kinds: new Set(), sort: "name" };

export const isFiltering = (f: Filters): boolean => f.query.trim() !== "" || f.kinds.size > 0;

/** The part of a path above its last slash, or "" for a file at the top. */
export const parentOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

export function matchesFile(file: CatalogFile, filters: Pick<Filters, "query" | "kinds">): boolean {
  if (filters.kinds.size > 0 && !filters.kinds.has(file.kind)) return false;
  const q = filters.query.trim().toLowerCase();
  if (q === "") return true;
  return q.split(/\s+/).every((word) => file.path.toLowerCase().includes(word) || file.description.toLowerCase().includes(word));
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export function sortFiles<T extends CatalogFile>(files: T[], sort: SortKey): T[] {
  const out = [...files];
  if (sort === "size") return out.sort((a, b) => b.bytes - a.bytes || byName(a, b));
  if (sort === "kind") return out.sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : byName(a, b)));
  return out.sort(byName);
}

function sortFolders(folders: CatalogFolder[], sort: SortKey): CatalogFolder[] {
  const out = [...folders];
  return sort === "size" ? out.sort((a, b) => b.bytes - a.bytes || byName(a, b)) : out.sort(byName);
}

export type Row = { type: "folder"; depth: number; folder: CatalogFolder; open: boolean } | { type: "file"; depth: number; file: CatalogFile };

/**
 * The rows to show. With no search or kind chip it is the tree, with the folders in `open` expanded. With one, it is a flat list of the files
 * that match, each with its whole path, because a match inside a closed folder would otherwise be hidden.
 */
export function visibleRows(catalog: FileCatalog, open: ReadonlySet<string>, filters: Filters): Row[] {
  if (isFiltering(filters)) {
    return sortFiles(
      catalog.files.filter((f) => matchesFile(f, filters)),
      filters.sort,
    ).map((file) => ({ type: "file", depth: 0, file }));
  }
  const subFolders = new Map<string, CatalogFolder[]>();
  for (const f of catalog.folders) subFolders.set(parentOf(f.path), [...(subFolders.get(parentOf(f.path)) ?? []), f]);
  const filesIn = new Map<string, CatalogFile[]>();
  for (const f of catalog.files) filesIn.set(parentOf(f.path), [...(filesIn.get(parentOf(f.path)) ?? []), f]);
  const rows: Row[] = [];
  const walk = (at: string, depth: number) => {
    for (const folder of sortFolders(subFolders.get(at) ?? [], filters.sort)) {
      const isOpen = open.has(folder.path);
      rows.push({ type: "folder", depth, folder, open: isOpen });
      if (isOpen) walk(folder.path, depth + 1);
    }
    for (const file of sortFiles(filesIn.get(at) ?? [], filters.sort)) rows.push({ type: "file", depth, file });
  };
  walk("", 0);
  return rows;
}

/** How many files of each kind there are, for the chips. */
export function kindCounts(files: CatalogFile[]): { kind: FileKind; count: number }[] {
  const counts = new Map<FileKind, number>();
  for (const f of files) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  return [...counts.entries()].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count || (a.kind < b.kind ? -1 : 1));
}

/** The folders to open to show a path, so a file picked from a search can be found in the tree. */
export function ancestorsOf(p: string): string[] {
  const parts = p.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** What a folder holds directly, for its overview: the sub-folders and the files one level down. */
export function folderContents(catalog: FileCatalog, at: string): { folders: CatalogFolder[]; files: CatalogFile[] } {
  return { folders: catalog.folders.filter((f) => parentOf(f.path) === at), files: catalog.files.filter((f) => parentOf(f.path) === at) };
}

/** Where the preview of a file is served from. */
export const previewPath = (refId: string, filePath: string): string => `/api/references/${encodeURIComponent(refId)}/files?path=${encodeURIComponent(filePath)}`;

/** A text preview stops here, so a big file cannot fill the page. */
export const PREVIEW_CHARS = 60_000;

export function clipPreview(text: string): { text: string; clipped: boolean } {
  return text.length > PREVIEW_CHARS ? { text: text.slice(0, PREVIEW_CHARS), clipped: true } : { text, clipped: false };
}

export function formatWhen(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
