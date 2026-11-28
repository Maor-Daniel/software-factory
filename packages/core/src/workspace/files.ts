import { lstat, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import { serial } from "../queue";
import { decodeText, scanText } from "../secrets";

/** Material: the files an entry keeps for its interview and its workers to read. Text, and PDF, because Claude Code can read nothing else here. */
export const MATERIAL_TEXT_EXT = [".md", ".txt", ".csv", ".tsv", ".json"] as const;
export const MAX_MATERIAL_TEXT_BYTES = 512 * 1024;
export const MAX_MATERIAL_PDF_BYTES = 20 * 1024 * 1024;
export const MAX_MATERIAL_FILES = 30;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,99}$/;
const ENTRY_ID = /^n-[0-9a-f]{8}$/;

export interface MaterialFile {
  name: string;
  bytes: number;
}

const invalid = (m: string) => new FactoryError("workspace-invalid", m);

/** The entry's material folder. Exported with the entry. */
export function materialDir(home: FactoryHome, entry: string): string {
  if (!ENTRY_ID.test(entry)) throw invalid(`Not a workspace entry id: ${entry}`);
  return home.resolve("workspace", entry, "files");
}

/** A name that is one safe path segment, or an error that says what to do. */
export function materialName(raw: string): string {
  const name = path.basename(String(raw ?? "").replace(/\\/g, "/")).trim();
  if (!NAME.test(name) || name.includes("..")) throw invalid("Rename the file with letters, digits, spaces, dots, dashes or underscores, at most 100 characters");
  return name;
}

const lacksFormat = (ext: string) =>
  [".xlsx", ".xls", ".docx", ".doc", ".pptx", ".ppt", ".zip", ".numbers", ".pages", ".key"].includes(ext)
    ? `Claude Code cannot read ${ext} files. Export it as a PDF, or as CSV for a table, and upload that`
    : `Only ${MATERIAL_TEXT_EXT.join(", ")} and .pdf files can be added`;

export async function listMaterial(home: FactoryHome, entry: string): Promise<MaterialFile[]> {
  const dir = materialDir(home, entry);
  const out: MaterialFile[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const info = await lstat(path.join(dir, name));
    if (info.isFile()) out.push({ name, bytes: info.size });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Keeps one file. Text is checked for secrets, as the entry is exported with the factory home; a PDF is checked by its first bytes. */
export async function addMaterial(home: FactoryHome, entry: string, rawName: string, data: Buffer): Promise<MaterialFile> {
  const name = materialName(rawName);
  const ext = path.extname(name).toLowerCase();
  const isPdf = ext === ".pdf";
  if (!isPdf && !(MATERIAL_TEXT_EXT as readonly string[]).includes(ext)) throw invalid(lacksFormat(ext));
  if (data.length === 0) throw invalid("The file is empty");
  if (isPdf) {
    if (data.length > MAX_MATERIAL_PDF_BYTES) throw invalid(`A PDF can be at most ${MAX_MATERIAL_PDF_BYTES / 1024 / 1024} MiB`);
    if (data.subarray(0, 5).toString("latin1") !== "%PDF-") throw invalid("That file is not a PDF");
  } else {
    if (data.length > MAX_MATERIAL_TEXT_BYTES) throw invalid(`A text file can be at most ${MAX_MATERIAL_TEXT_BYTES / 1024} KiB`);
    const text = decodeText(data);
    if (text === null) throw invalid("That file is not text");
    const found = scanText(text);
    if (found.length > 0) throw invalid(`The file looks like it holds a secret (${found.map((f) => `${f.rule} on line ${f.line}`).join(", ")}). Take it out and add it again`);
    data = Buffer.from(text.replace(/\r\n?/g, "\n"));
  }
  return serial(`${home.root}\0material\0${entry}`, async () => {
    const have = await listMaterial(home, entry);
    if (!have.some((f) => f.name === name) && have.length >= MAX_MATERIAL_FILES) throw invalid(`An entry can have at most ${MAX_MATERIAL_FILES} files`);
    await atomicWrite(path.join(materialDir(home, entry), name), data);
    return { name, bytes: data.length };
  });
}

export async function removeMaterial(home: FactoryHome, entry: string, rawName: string): Promise<void> {
  const file = path.join(materialDir(home, entry), materialName(rawName));
  if (!(await stat(file).catch(() => null))?.isFile()) throw new FactoryError("workspace-not-found", `No file ${rawName}`);
  await rm(file);
}
