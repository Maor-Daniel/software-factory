import { createHash } from "node:crypto";
import { mkdir, open, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import { HIDDEN_FOLDERS, type Resolved, isProtectedPath, isSensitiveName, resolveInside, statOrNull } from "./guard";

const MiB = 1024 * 1024;
export const FILE_LIMITS = {
  /** The most a text file can be to open or edit on screen. */
  textBytes: 2 * MiB,
  /** The most entries shown for one folder. */
  entries: 2000,
  /** The most a search looks at, so a huge checkout stays cheap. */
  searchVisited: 20000,
  searchResults: 50,
  searchDepth: 10,
} as const;

export type FileKind = "markdown" | "text" | "image" | "pdf" | "binary";

const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const IMAGE_MAGIC: Record<string, (b: Buffer) => boolean> = {
  png: (b) => b.subarray(0, 4).toString("hex") === "89504e47",
  jpg: (b) => b[0] === 0xff && b[1] === 0xd8,
  jpeg: (b) => b[0] === 0xff && b[1] === 0xd8,
  gif: (b) => b.subarray(0, 3).toString() === "GIF",
  webp: (b) => b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP",
};

const extOf = (name: string): string => {
  const at = name.lastIndexOf(".");
  return at <= 0 ? "" : name.slice(at + 1).toLowerCase();
};

/** What a file is, from its name and its first bytes. A picture or PDF must really be one: the name alone never decides what is sent to the page. */
export function workspaceKindOf(name: string, head: Buffer): FileKind {
  const ext = extOf(name);
  if (ext in IMAGE_MIME && IMAGE_MAGIC[ext]?.(head)) return "image";
  if (ext === "pdf" && head.subarray(0, 5).toString() === "%PDF-") return "pdf";
  if (head.includes(0)) return "binary";
  return ext === "md" || ext === "markdown" ? "markdown" : "text";
}

export const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

async function head(abs: string, n = 8192): Promise<Buffer> {
  const fh = await open(abs, "r");
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export interface FileEntry {
  name: string;
  path: string;
  type: "dir" | "file" | "link";
  bytes: number;
  /** Starts with a dot. */
  hidden: boolean;
  /** Looks like it holds a secret: listed, never opened or attached. */
  protected: boolean;
  kind?: FileKind;
}

export interface Listing {
  path: string;
  entries: FileEntry[];
  truncated: boolean;
}

const byName = (a: FileEntry, b: FileEntry): number => (a.type === "dir") === (b.type === "dir") ? a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || (a.name < b.name ? -1 : 1) : a.type === "dir" ? -1 : 1;

export async function listFolder(root: string, rawPath: unknown, opts: { showHidden?: boolean } = {}): Promise<Listing> {
  const at = await resolveInside(root, rawPath);
  const info = await statOrNull(at.abs);
  if (!info) throw new FactoryError("file-not-found", `There is no folder at ${at.rel || "the project root"}`);
  const names = await readdir(at.abs, { withFileTypes: true }).catch(() => {
    throw new FactoryError("file-invalid", `${at.rel || "The project root"} is not a folder`);
  });
  const entries: FileEntry[] = [];
  for (const d of names) {
    if (HIDDEN_FOLDERS.includes(d.name)) continue;
    const hidden = d.name.startsWith(".");
    if (hidden && !opts.showHidden) continue;
    const rel = at.rel === "" ? d.name : `${at.rel}/${d.name}`;
    const full = path.join(at.abs, d.name);
    const protectedName = isSensitiveName(d.name);
    if (d.isDirectory()) entries.push({ name: d.name, path: rel, type: "dir", bytes: 0, hidden, protected: false });
    else if (d.isFile()) {
      const st = await statOrNull(full);
      entries.push({ name: d.name, path: rel, type: "file", bytes: st?.size ?? 0, hidden, protected: protectedName });
    } else entries.push({ name: d.name, path: rel, type: "link", bytes: 0, hidden, protected: true });
    if (entries.length >= FILE_LIMITS.entries) break;
  }
  entries.sort(byName);
  return { path: at.rel, entries, truncated: names.length > FILE_LIMITS.entries };
}

export interface FileView {
  path: string;
  name: string;
  kind: FileKind;
  bytes: number;
  hash: string;
  /** The text, for text and markdown files within the limit. */
  text: string | null;
  /** The file is text but too large to open here. */
  tooLarge: boolean;
}

async function regularFile(r: Resolved): Promise<NonNullable<Awaited<ReturnType<typeof statOrNull>>>> {
  const st = await statOrNull(r.abs);
  if (!st) throw new FactoryError("file-not-found", `There is no file at ${r.rel}`);
  if (!st.isFile()) throw new FactoryError("file-invalid", `${r.rel} is not a file`);
  return st;
}

export async function readWorkspaceFile(root: string, rawPath: unknown): Promise<FileView> {
  const r = await resolveInside(root, rawPath);
  if (r.rel === "") throw new FactoryError("file-invalid", "Say which file to open");
  const st = await regularFile(r);
  const name = path.posix.basename(r.rel);
  const kind = workspaceKindOf(name, await head(r.abs));
  if (kind === "image" || kind === "pdf" || kind === "binary") return { path: r.rel, name, kind, bytes: st.size, hash: await hashOf(r.abs), text: null, tooLarge: false };
  if (st.size > FILE_LIMITS.textBytes) return { path: r.rel, name, kind, bytes: st.size, hash: "", text: null, tooLarge: true };
  const data = await readFile(r.abs);
  return { path: r.rel, name, kind, bytes: st.size, hash: sha256(data), text: data.toString("utf8"), tooLarge: false };
}

async function hashOf(abs: string): Promise<string> {
  return sha256(await readFile(abs));
}

/** The bytes of a picture or PDF, for the viewer. Only what really is a picture or PDF is handed out. */
export async function readMedia(root: string, rawPath: unknown): Promise<{ data: Buffer; mime: string }> {
  const r = await resolveInside(root, rawPath);
  const st = await regularFile(r);
  if (st.size > 25 * MiB) throw new FactoryError("file-invalid", "That file is too large to show here");
  const name = path.posix.basename(r.rel);
  const data = await readFile(r.abs);
  const kind = workspaceKindOf(name, data.subarray(0, 8192));
  if (kind === "pdf") return { data, mime: "application/pdf" };
  if (kind === "image") return { data, mime: IMAGE_MIME[extOf(name)] as string };
  throw new FactoryError("file-invalid", "Only pictures and PDFs are shown from here");
}

/** The text of a file as it is now, or null when there is none. For approvals, which need to know what a change replaces. */
export async function currentText(root: string, rel: string): Promise<{ text: string; hash: string } | null> {
  const r = await resolveInside(root, rel, { allowProtected: true });
  const st = await statOrNull(r.abs);
  if (!st?.isFile() || st.size > FILE_LIMITS.textBytes) return null;
  const data = await readFile(r.abs);
  if (data.includes(0)) return null;
  return { text: data.toString("utf8"), hash: sha256(data) };
}

/** The hash of the file's bytes as they are now, whatever its size or kind, or "" when there is no file. */
export async function currentHash(root: string, rel: string): Promise<string> {
  const r = await resolveInside(root, rel, { allowProtected: true });
  const st = await statOrNull(r.abs);
  return st?.isFile() ? hashOf(r.abs) : "";
}

/**
 * Saves text to a file. A file that is there must be named by the hash of what the page last read, so an edit never silently overwrites a
 * change made meanwhile (by Claude, or in another editor). A new file must not collide with one that appeared in the meantime.
 */
export async function writeWorkspaceFile(root: string, rawPath: unknown, content: string, expectHash: string | null): Promise<{ path: string; hash: string; bytes: number; created: boolean }> {
  const r = await resolveInside(root, rawPath);
  if (r.rel === "") throw new FactoryError("file-invalid", "Say which file to save");
  if (Buffer.byteLength(content) > FILE_LIMITS.textBytes) throw new FactoryError("file-invalid", `A file can be at most ${FILE_LIMITS.textBytes / MiB} MiB here`);
  const st = await statOrNull(r.abs);
  if (st && !st.isFile()) throw new FactoryError("file-invalid", `${r.rel} is ${st.isDirectory() ? "a folder" : "not a file"}`);
  if (st) {
    if (expectHash === null) throw new FactoryError("file-conflict", `${r.rel} already exists. Open it to change it`);
    if ((await hashOf(r.abs)) !== expectHash) throw new FactoryError("file-conflict", `${r.rel} changed since you opened it. Reload it to see the new version`);
  } else if (expectHash !== null) throw new FactoryError("file-conflict", `${r.rel} is gone, so it was not saved`);
  const parent = path.dirname(r.abs);
  const pst = await statOrNull(parent);
  if (pst && !pst.isDirectory()) throw new FactoryError("file-invalid", "A part of that path is a file, so it cannot be a folder");
  await mkdir(parent, { recursive: true });
  await atomicWrite(r.abs, content, st ? st.mode & 0o777 : 0o644);
  return { path: r.rel, hash: sha256(content), bytes: Buffer.byteLength(content), created: !st };
}

export async function deleteWorkspaceFile(root: string, rawPath: unknown, expectHash: string | null): Promise<void> {
  const r = await resolveInside(root, rawPath);
  await regularFile(r);
  if (expectHash !== null && (await hashOf(r.abs)) !== expectHash) throw new FactoryError("file-conflict", `${r.rel} changed since you opened it, so it was not deleted`);
  await rm(r.abs, { force: true });
}

export interface FileSearchHit {
  path: string;
  name: string;
}

/** Files whose path contains the words typed, for the picker. Hidden folders, `.git` and secrets are not looked at. */
export async function searchFiles(root: string, query: string, limit: number = FILE_LIMITS.searchResults): Promise<FileSearchHit[]> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const { abs: rootAbs } = await resolveInside(root, "");
  const hits: { path: string; score: number }[] = [];
  let visited = 0;
  let level: { abs: string; rel: string }[] = [{ abs: rootAbs, rel: "" }];
  for (let depth = 0; depth <= FILE_LIMITS.searchDepth && level.length > 0 && visited < FILE_LIMITS.searchVisited; depth++) {
    const next: { abs: string; rel: string }[] = [];
    for (const dir of level) {
      const names = await readdir(dir.abs, { withFileTypes: true }).catch(() => []);
      for (const d of names) {
        if (visited++ > FILE_LIMITS.searchVisited) break;
        if (d.name.startsWith(".") || d.name === "node_modules") continue;
        const rel = dir.rel === "" ? d.name : `${dir.rel}/${d.name}`;
        if (d.isDirectory()) next.push({ abs: path.join(dir.abs, d.name), rel });
        else if (d.isFile() && !isProtectedPath(rel)) {
          const low = rel.toLowerCase();
          if (words.every((w) => low.includes(w))) hits.push({ path: rel, score: (low.split("/").at(-1) ?? "").includes(words[0] ?? "") ? 0 : 1 });
        }
      }
    }
    level = next;
    if (hits.length >= limit * 4) break;
  }
  hits.sort((a, b) => a.score - b.score || a.path.length - b.path.length || (a.path < b.path ? -1 : 1));
  return hits.slice(0, limit).map((h) => ({ path: h.path, name: path.posix.basename(h.path) }));
}

/** Checks that each path is a real, readable, ordinary file inside the project, for files attached to a message. Returns them cleaned. */
export async function checkAttachments(root: string, paths: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const raw of paths) {
    const r = await resolveInside(root, raw);
    if (r.rel === "") throw new FactoryError("file-invalid", "Attach files, not the whole project");
    await regularFile(r);
    if (!out.includes(r.rel)) out.push(r.rel);
  }
  return out;
}
