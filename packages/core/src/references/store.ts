import { randomBytes } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";
import { atomicWrite, readJsonl } from "../fsx";
import type { FactoryHome } from "../home";
import { serial } from "../queue";
import { REFERENCE_KINDS, type Reference, ReferenceSchema, isSafeRelativePath } from "../schemas";
import { allowedKinds, checkUpload, displayName } from "./files";
import { normalizeUrl } from "./net";

const INDEX = "references/index.jsonl";
const FILES_ROOT = ["references", "files"] as const;
const REF_ID = /^[A-Za-z0-9_-]{4,64}$/;
export const MAX_TAGS = 20;

export const referenceQueue = (home: FactoryHome) => `${home.root}\0references`;

function invalid(message: string): FactoryError {
  return new FactoryError("reference-invalid", message);
}

// ---- what a person may type, cleaned -------------------------------------------------------------------------------------

/** A title is one line. A line break in it would let it break out of the bullet it becomes in a worker's brief. */
export function cleanTitle(raw: unknown): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is being removed
  const title = String(raw ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  if (title === "") throw invalid("A reference needs a title");
  return title.slice(0, 200);
}

export function cleanTags(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const tags = new Set<string>();
  for (const item of list) {
    const tag = String(item)
      .toLowerCase()
      .trim()
      .replace(/\s+/g, "-")
      .replace(/[^a-z0-9._-]/g, "")
      .replace(/^[._-]+/, "")
      .slice(0, 40);
    if (tag !== "") tags.add(tag);
  }
  if (tags.size > MAX_TAGS) throw invalid(`A reference can have at most ${MAX_TAGS} tags`);
  return [...tags];
}

export function cleanNote(raw: unknown): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters other than a line break and a tab are removed
  const note = String(raw ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (note.length > 2000) throw invalid("A note can be at most 2000 characters");
  return note;
}

function cleanKind(raw: unknown, fallback: Reference["kind"]): Reference["kind"] {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (!(REFERENCE_KINDS as readonly string[]).includes(String(raw))) throw invalid(`Unknown kind: ${String(raw)}`);
  return raw as Reference["kind"];
}

/** A guess at what a web address is, from where it points. A person can change it. */
export function guessKind(url: URL): Reference["kind"] {
  const p = url.pathname.toLowerCase();
  if (p.endsWith(".pdf")) return "pdf";
  if (/\.(png|jpe?g|gif|webp)$/.test(p)) return "image";
  if (/\.(mp4|webm)$/.test(p)) return "video";
  if (/(^|\.)(speakerdeck\.com|slideshare\.net|pitch\.com)$/.test(url.hostname) || (url.hostname === "docs.google.com" && p.startsWith("/presentation"))) return "deck";
  return "site";
}

// ---- reading and writing the index --------------------------------------------------------------------------------------

export async function listReferences(home: FactoryHome): Promise<Reference[]> {
  return (await readJsonl(home.resolve(INDEX), ReferenceSchema)).items;
}

export async function writeAllReferences(home: FactoryHome, refs: Reference[]): Promise<void> {
  await atomicWrite(home.resolve(INDEX), refs.map((r) => JSON.stringify(r)).join("\n") + (refs.length > 0 ? "\n" : ""));
}

function assertId(id: string): void {
  if (!REF_ID.test(id)) throw invalid(`Not a reference id: ${id}`);
}

export function newReferenceId(existing: Reference[]): string {
  for (;;) {
    const id = `r-${randomBytes(4).toString("hex")}`;
    if (!existing.some((r) => r.id === id)) return id;
  }
}

export async function getReference(home: FactoryHome, id: string): Promise<Reference> {
  assertId(id);
  const found = (await listReferences(home)).find((r) => r.id === id);
  if (!found) throw new FactoryError("reference-not-found", `No reference with id ${id}`);
  return found;
}

/** The place of a file the library keeps. It can never be outside the library's own folder. */
export function referenceFilePath(home: FactoryHome, rel: string): string {
  if (!isSafeRelativePath(rel)) throw invalid("Not a path inside the reference library");
  return home.resolve(...FILES_ROOT, ...rel.split("/"));
}

/** Add a reference that is already complete. It is checked, and written after the ones already there. */
export async function addReference(home: FactoryHome, input: unknown): Promise<Reference> {
  const ref = ReferenceSchema.parse(input);
  await serial(referenceQueue(home), async () => writeAllReferences(home, [...(await listReferences(home)), ref]));
  return ref;
}

// ---- creating ----------------------------------------------------------------------------------------------------------------

export interface UrlReferenceInput {
  url: string;
  title?: string;
  kind?: string;
  tags?: unknown;
  note?: string;
}

export async function createUrlReference(home: FactoryHome, input: UrlReferenceInput): Promise<Reference> {
  const url = normalizeUrl(input.url);
  const title = cleanTitle(input.title && input.title.trim() !== "" ? input.title : url.hostname.replace(/^www\./, ""));
  const kind = cleanKind(input.kind, guessKind(url));
  const tags = cleanTags(input.tags);
  const note = cleanNote(input.note);
  return serial(referenceQueue(home), async () => {
    const all = await listReferences(home);
    const ref: Reference = ReferenceSchema.parse({ id: newReferenceId(all), kind, title, url: url.href, tags, note, captured_at: new Date().toISOString() });
    await writeAllReferences(home, [...all, ref]);
    return ref;
  });
}

export interface FileReferenceInput {
  /** The name the file came with. */
  name: string;
  data: Buffer;
  title?: string;
  kind?: string;
  tags?: unknown;
  note?: string;
}

export async function createFileReference(home: FactoryHome, input: FileReferenceInput): Promise<Reference> {
  const { type, fileName } = checkUpload(input.name, input.data);
  const original = displayName(input.name);
  const title = cleanTitle(input.title && input.title.trim() !== "" ? input.title : original.replace(/\.[A-Za-z0-9]{1,8}$/, "") || fileName);
  const kind = cleanKind(input.kind, type.kind);
  if (!allowedKinds(type).includes(kind)) throw invalid(`A ${type.kind} file can be kept as ${allowedKinds(type).join(", ")}, not as ${kind}`);
  const tags = cleanTags(input.tags);
  const note = cleanNote(input.note);

  return serial(referenceQueue(home), async () => {
    const all = await listReferences(home);
    const id = newReferenceId(all);
    const file = `${id}/${fileName}`;
    const target = referenceFilePath(home, file);
    try {
      await atomicWrite(target, input.data);
      const ref: Reference = ReferenceSchema.parse({
        id,
        kind,
        title,
        file,
        tags,
        note,
        captured_at: new Date().toISOString(),
        mime: type.mime,
        bytes: input.data.length,
        ...(original !== "" ? { original_name: original } : {}),
      });
      await writeAllReferences(home, [...all, ref]);
      return ref;
    } catch (err) {
      // Only the folder this call just made goes, and only because the record was never written.
      await rm(path.dirname(target), { recursive: true, force: true });
      throw err;
    }
  });
}

// ---- changing and removing --------------------------------------------------------------------------------------------------

export interface ReferencePatch {
  title?: string;
  kind?: string;
  tags?: unknown;
  note?: string;
  url?: string;
}

export async function updateReference(home: FactoryHome, id: string, patch: ReferencePatch): Promise<Reference> {
  assertId(id);
  return serial(referenceQueue(home), async () => {
    const all = await listReferences(home);
    const at = all.findIndex((r) => r.id === id);
    const current = all[at];
    if (at === -1 || !current) throw new FactoryError("reference-not-found", `No reference with id ${id}`);

    const next: Reference = { ...current };
    if (patch.title !== undefined) next.title = cleanTitle(patch.title);
    if (patch.tags !== undefined) next.tags = cleanTags(patch.tags);
    if (patch.note !== undefined) next.note = cleanNote(patch.note);
    if (patch.kind !== undefined) {
      next.kind = cleanKind(patch.kind, current.kind);
      if (current.mime) {
        const kinds = current.mime === "application/pdf" ? ["pdf", "deck", "other"] : current.mime.startsWith("video/") ? ["video", "other"] : ["image", "other"];
        if (!kinds.includes(next.kind)) throw invalid(`This file can be kept as ${kinds.join(", ")}, not as ${next.kind}`);
      }
    }
    if (patch.url !== undefined) {
      if (current.file) throw invalid("An uploaded file has no address to change");
      next.url = normalizeUrl(patch.url).href;
      // A screenshot of the old address would be a picture of something else.
      if (next.url !== current.url && current.thumb) {
        // Only a thumbnail in the reference's own folder is removed. One that a record points at elsewhere is left alone.
        if (current.thumb.startsWith(`${id}/`)) await rm(referenceFilePath(home, current.thumb), { force: true });
        next.thumb = undefined;
      }
    }
    const parsed = ReferenceSchema.parse(JSON.parse(JSON.stringify(next)));
    all[at] = parsed;
    await writeAllReferences(home, all);
    return parsed;
  });
}

export async function deleteReference(home: FactoryHome, id: string): Promise<void> {
  assertId(id);
  await serial(referenceQueue(home), async () => {
    const all = await listReferences(home);
    const ref = all.find((r) => r.id === id);
    if (!ref) throw new FactoryError("reference-not-found", `No reference with id ${id}`);
    await writeAllReferences(home, all.filter((r) => r.id !== id));
    // Only the folder the library made for this reference is removed. A record that points at a file somewhere else leaves that file alone.
    const folder = referenceFilePath(home, id);
    if ((await stat(folder).catch(() => null))?.isDirectory()) await rm(folder, { recursive: true, force: true });
  });
}

/** Keep a screenshot as a reference's thumbnail, replacing an earlier one. */
export async function setReferenceThumbnail(home: FactoryHome, id: string, png: Buffer): Promise<Reference> {
  assertId(id);
  return serial(referenceQueue(home), async () => {
    const all = await listReferences(home);
    const at = all.findIndex((r) => r.id === id);
    const current = all[at];
    if (at === -1 || !current) throw new FactoryError("reference-not-found", `No reference with id ${id}`);
    const rel = `${id}/thumb.png`;
    await mkdir(path.dirname(referenceFilePath(home, rel)), { recursive: true });
    await atomicWrite(referenceFilePath(home, rel), png);
    const next = ReferenceSchema.parse({ ...current, thumb: rel });
    all[at] = next;
    await writeAllReferences(home, all);
    return next;
  });
}
