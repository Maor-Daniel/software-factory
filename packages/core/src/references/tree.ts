import { lstat, mkdir, readdir, realpath, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import { serial } from "../queue";
import { type Reference, ReferenceSchema, isSafeRelativePath } from "../schemas";
import { decodeText, scanText } from "../secrets";
import { MiB, sniffFile } from "./files";
import { cleanNote, cleanTags, cleanTitle, getReference, listReferences, newReferenceId, referenceFilePath, referenceQueue, writeAllReferences } from "./store";

/** Every limit of a folder entry in one place. The messages say what to do, so a person is never left with only a refusal. */
export const TREE_LIMITS = {
  filesPerFolder: 100,
  filesPerEntry: 1000,
  /** How many folders deep a file can sit. */
  depth: 6,
  /** The biggest the index handed to a model can be, in characters (about 2000 tokens). */
  indexChars: 8000,
  segmentChars: 80,
  textBytes: 2 * MiB,
} as const;

export type TreeKind = "image" | "pdf" | "video" | "text" | "table" | "json";

/** What a file in a folder entry is, from its name. Content is checked when it is uploaded, and again when it is served. */
const BY_EXT: Record<string, { kind: TreeKind; mime: string }> = {
  png: { kind: "image", mime: "image/png" },
  jpg: { kind: "image", mime: "image/jpeg" },
  jpeg: { kind: "image", mime: "image/jpeg" },
  gif: { kind: "image", mime: "image/gif" },
  webp: { kind: "image", mime: "image/webp" },
  pdf: { kind: "pdf", mime: "application/pdf" },
  mp4: { kind: "video", mime: "video/mp4" },
  webm: { kind: "video", mime: "video/webm" },
  md: { kind: "text", mime: "text/markdown" },
  txt: { kind: "text", mime: "text/plain" },
  csv: { kind: "table", mime: "text/csv" },
  tsv: { kind: "table", mime: "text/tab-separated-values" },
  json: { kind: "json", mime: "application/json" },
};

export const TREE_EXTENSIONS = Object.keys(BY_EXT);

export const extOf = (name: string): string => {
  const at = name.lastIndexOf(".");
  return at <= 0 ? "" : name.slice(at + 1).toLowerCase();
};

export function treeKindOf(name: string): TreeKind | null {
  return BY_EXT[extOf(name)]?.kind ?? null;
}

function invalid(message: string): FactoryError {
  return new FactoryError("reference-invalid", message);
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * A path inside a folder entry, checked. Absolute paths, `..`, backslashes, hidden names and anything outside letters, digits, dots, dashes and
 * underscores are refused, never quietly rewritten: a person should see the name they get.
 */
export function cleanTreePath(raw: unknown): { path: string; segments: string[]; name: string; folders: string[] } {
  const rel = typeof raw === "string" ? raw.trim() : "";
  if (rel === "") throw invalid("Say where the file goes, for example docs/spec.md");
  if (!isSafeRelativePath(rel)) throw invalid(`"${rel.slice(0, 80)}" is not a path inside the entry. Use a relative path such as docs/spec.md, with no leading slash, no .. and no backslash`);
  const segments = rel.split("/");
  for (const seg of segments) {
    if (seg.length > TREE_LIMITS.segmentChars) throw invalid(`A folder or file name can be at most ${TREE_LIMITS.segmentChars} characters: shorten "${seg.slice(0, 30)}..."`);
    if (seg.startsWith(".")) throw invalid(`"${seg}" starts with a dot. Hidden files are not kept, so rename it`);
    if (!SEGMENT.test(seg)) throw invalid(`"${seg}" has characters that are not allowed. Use letters, digits, dots, dashes and underscores`);
  }
  const folders = segments.slice(0, -1);
  if (folders.length > TREE_LIMITS.depth) throw invalid(`That is ${folders.length} folders deep. The limit is ${TREE_LIMITS.depth}: put the file higher up`);
  const name = segments[segments.length - 1] as string;
  if (!(extOf(name) in BY_EXT)) throw invalid(`"${name}" is not a kind of file the entry keeps. Use ${TREE_EXTENSIONS.map((e) => `.${e}`).join(", ")}`);
  return { path: rel, segments, name, folders };
}

/** What an upload is, from its content and its name together. The two have to agree, and text is looked through for secrets. */
export function checkTreeUpload(name: string, data: Buffer): { kind: TreeKind; mime: string } {
  if (data.length === 0) throw invalid("The file is empty");
  const want = BY_EXT[extOf(name)];
  if (!want) throw invalid(`"${name}" is not a kind of file the entry keeps`);
  const sniffed = sniffFile(data);
  if (want.kind === "text" || want.kind === "table" || want.kind === "json") {
    if (sniffed) throw invalid(`"${name}" says it is text, but its content is a ${sniffed.kind}. Rename it`);
    if (data.length > TREE_LIMITS.textBytes) throw invalid(`That file is larger than ${TREE_LIMITS.textBytes / MiB} MiB. Split it into smaller files`);
    const text = decodeText(data);
    if (text === null) throw invalid(`"${name}" is not text`);
    const found = scanText(text);
    if (found.length > 0) {
      throw invalid(`"${name}" looks like it holds a secret (${[...new Set(found.map((f) => f.rule))].join(", ")} on line ${found[0]?.line}). Take it out and upload again`);
    }
    return want;
  }
  if (!sniffed) throw invalid(`"${name}" is not a ${want.kind} the library can keep. It takes PNG, JPEG, GIF and WebP images, PDFs, and MP4 and WebM videos`);
  if (sniffed.kind !== want.kind || (want.kind === "image" && sniffed.mime !== want.mime)) {
    throw invalid(`"${name}" says it is ${want.mime}, but its content is ${sniffed.mime}. Rename it`);
  }
  if (data.length > sniffed.maxBytes) throw invalid(`That ${sniffed.kind} is larger than ${sniffed.maxBytes / MiB} MiB`);
  return want;
}

// ---- walking the disk -------------------------------------------------------------------------------------------------------

export interface EntryFile {
  /** Relative to the entry's folder. */
  path: string;
  name: string;
  bytes: number;
  kind: TreeKind;
  /** Last change, in milliseconds since the epoch. */
  mtimeMs: number;
}

export interface EntryFolder {
  path: string;
  name: string;
  files: EntryFile[];
  folders: EntryFolder[];
  /** Files in this folder and everything under it. */
  count: number;
  /** Their size together. */
  bytes: number;
}

export interface WalkedEntry {
  root: EntryFolder;
  /** The walk stopped at a limit, so the numbers are a floor. */
  truncated: boolean;
}

/**
 * The files of a folder entry, read from the disk now. Hidden names and links are left out, and the walk stops a little past the limits,
 * so a folder somebody filled by hand is cheap to look at.
 */
export async function walkTree(rootAbs: string, opts: { maxFiles?: number } = {}): Promise<WalkedEntry> {
  const maxFiles = opts.maxFiles ?? TREE_LIMITS.filesPerEntry;
  let seen = 0;
  let truncated = false;
  const visit = async (abs: string, rel: string, depth: number): Promise<EntryFolder> => {
    const folder: EntryFolder = { path: rel, name: path.posix.basename(rel), files: [], folders: [], count: 0, bytes: 0 };
    const entries = (await readdir(abs, { withFileTypes: true }).catch(() => [])).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.name.endsWith(".tmp") || e.name.length > TREE_LIMITS.segmentChars || !SEGMENT.test(e.name)) continue;
      const childRel = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (depth >= TREE_LIMITS.depth) {
          truncated = true;
          continue;
        }
        if (truncated) continue;
        const child = await visit(path.join(abs, e.name), childRel, depth + 1);
        if (child.count > 0) folder.folders.push(child);
      } else if (e.isFile()) {
        const kind = treeKindOf(e.name);
        if (kind === null) continue;
        if (seen >= maxFiles) {
          truncated = true;
          break;
        }
        const info = await lstat(path.join(abs, e.name)).catch(() => null);
        if (!info?.isFile()) continue;
        seen++;
        folder.files.push({ path: childRel, name: e.name, bytes: info.size, kind, mtimeMs: Math.floor(info.mtimeMs) });
      }
    }
    folder.count = folder.files.length + folder.folders.reduce((n, f) => n + f.count, 0);
    folder.bytes = folder.files.reduce((n, f) => n + f.bytes, 0) + folder.folders.reduce((n, f) => n + f.bytes, 0);
    return folder;
  };
  return { root: await visit(rootAbs, "", 0), truncated };
}

// ---- writing and removing -----------------------------------------------------------------------------------------------------

/** Make sure no part of the way down to a path is a link or a plain file, and that the real place is inside the entry. */
async function assertInside(rootAbs: string, folders: string[], create: boolean): Promise<string> {
  if (create) await mkdir(rootAbs, { recursive: true });
  const rootReal = await realpath(rootAbs).catch(() => rootAbs);
  let at = rootAbs;
  for (const seg of folders) {
    at = path.join(at, seg);
    const info = await lstat(at).catch(() => null);
    if (info === null) {
      if (!create) return at;
      await mkdir(at);
      continue;
    }
    if (info.isSymbolicLink()) throw invalid(`"${seg}" is a link. Links are not followed: remove it`);
    if (!info.isDirectory()) throw invalid(`"${seg}" is a file, so it cannot also be a folder`);
  }
  const real = await realpath(at).catch(() => at);
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) throw invalid("That path leads outside the entry");
  return at;
}

async function requireFolderEntry(home: FactoryHome, id: string): Promise<Reference> {
  const ref = await getReference(home, id);
  if (ref.tree !== true) throw invalid("Only a folder entry holds files in folders");
  return ref;
}

/** The place of a file in a folder entry, checked on the way down. It is never a link and never outside the entry. */
export async function treeFilePath(home: FactoryHome, id: string, rawPath: unknown): Promise<string> {
  await requireFolderEntry(home, id);
  const clean = cleanTreePath(rawPath);
  const root = referenceFilePath(home, id);
  const dir = await assertInside(root, clean.folders, false);
  return path.join(dir, clean.name);
}

export interface FolderEntryInput {
  title: string;
  tags?: unknown;
  note?: string;
}

/** A new, empty folder entry. Files are added by path, and folders exist only while a file is in them. */
export async function createFolderReference(home: FactoryHome, input: FolderEntryInput): Promise<Reference> {
  const title = cleanTitle(input.title);
  const tags = cleanTags(input.tags);
  const note = cleanNote(input.note);
  return serial(referenceQueue(home), async () => {
    const all = await listReferences(home);
    const id = newReferenceId(all);
    await mkdir(referenceFilePath(home, id), { recursive: true });
    const ref: Reference = ReferenceSchema.parse({ id, kind: "other", title, tags, note, captured_at: new Date().toISOString(), tree: true });
    try {
      await writeAllReferences(home, [...all, ref]);
    } catch (err) {
      await rm(referenceFilePath(home, id), { recursive: true, force: true });
      throw err;
    }
    return ref;
  });
}

async function siblingNames(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

/**
 * Put a file at a path in a folder entry, replacing what is there. The type, the size and the secret check apply in any folder, and the
 * limits are counted inside the queue, so two uploads at once cannot both slip under a limit.
 */
export async function addFileToEntry(home: FactoryHome, id: string, rawPath: unknown, data: Buffer): Promise<{ path: string; bytes: number; kind: TreeKind }> {
  const clean = cleanTreePath(rawPath);
  const type = checkTreeUpload(clean.name, data);
  await requireFolderEntry(home, id);
  return serial(referenceQueue(home), async () => {
    const root = referenceFilePath(home, id);
    const walked = await walkTree(root, { maxFiles: TREE_LIMITS.filesPerEntry + 1 });
    const folderAt = clean.folders.reduce<EntryFolder | undefined>((f, seg) => f?.folders.find((x) => x.name === seg), walked.root);
    const exists = (folderAt ?? (clean.folders.length === 0 ? walked.root : undefined))?.files.some((f) => f.name === clean.name) ?? false;
    if (!exists) {
      if (walked.root.count >= TREE_LIMITS.filesPerEntry) throw invalid(`This entry already has ${TREE_LIMITS.filesPerEntry} files, which is the most it can hold. Remove some, or start a second entry`);
      const inFolder = clean.folders.length === 0 ? walked.root : folderAt;
      if ((inFolder?.files.length ?? 0) >= TREE_LIMITS.filesPerFolder) {
        throw invalid(`The folder "${clean.folders.join("/") || "top level"}" already has ${TREE_LIMITS.filesPerFolder} files. Put this one in a sub-folder, or remove some`);
      }
    }
    const dir = await assertInside(root, clean.folders, true);
    // A name that differs only in case would be the same file on some disks, and two files on others.
    const clash = (await siblingNames(dir)).find((n) => n !== clean.name && n.toLowerCase() === clean.name.toLowerCase());
    if (clash) throw invalid(`"${clash}" is already in that folder, and "${clean.name}" would be the same name on some disks. Use one name`);
    const target = path.join(dir, clean.name);
    const info = await lstat(target).catch(() => null);
    if (info && !info.isFile()) throw invalid(`"${clean.name}" is ${info.isDirectory() ? "a folder" : "a link"}. Choose another name`);
    await atomicWrite(target, data);
    return { path: clean.path, bytes: data.length, kind: type.kind };
  });
}

/** Remove one file by its path, and then any folders it leaves empty. The entry's own folder stays. */
export async function removeFileFromEntry(home: FactoryHome, id: string, rawPath: unknown): Promise<void> {
  const clean = cleanTreePath(rawPath);
  await requireFolderEntry(home, id);
  await serial(referenceQueue(home), async () => {
    const root = referenceFilePath(home, id);
    const dir = await assertInside(root, clean.folders, false);
    const target = path.join(dir, clean.name);
    const info = await lstat(target).catch(() => null);
    if (!info) throw new FactoryError("reference-not-found", `There is no file at ${clean.path}`);
    if (info.isDirectory()) throw invalid(`${clean.path} is a folder. Remove its files one by one`);
    await rm(target, { force: true });
    for (let n = clean.folders.length; n > 0; n--) {
      const folder = path.join(root, ...clean.folders.slice(0, n));
      if ((await readdir(folder).catch(() => ["x"])).length > 0) break;
      await rmdir(folder).catch(() => undefined);
    }
  });
}
