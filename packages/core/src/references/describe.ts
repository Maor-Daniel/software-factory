import { open } from "node:fs/promises";
import { decodeText } from "../secrets";
import type { TreeKind } from "./tree";

/** How much of a file is read to describe it. A description comes from the file itself, with no model, and has to stay cheap. */
const HEAD_BYTES = 64 * 1024;
const PDF_BYTES = 8 * 1024 * 1024;
const TABLE_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_KEYS = 12;
const MAX_COLUMNS = 12;

async function readHead(file: string, max: number): Promise<{ data: Buffer; size: number }> {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    const data = Buffer.alloc(Math.min(size, max));
    const { bytesRead } = await fh.read(data, 0, data.length, 0);
    return { data: data.subarray(0, bytesRead), size };
  } finally {
    await fh.close();
  }
}

/** Markdown marks that would only be noise in a one-line description. */
const plain = (line: string): string =>
  line
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/^\s*>+\s*/, "")
    .replace(/[*_`]+/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim();

/** The first heading of a text, or else its first meaningful line. Front matter, fences, rules and bare links are not meaningful. */
export function describeText(text: string): string | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, n) => n > 0 && l.trim() === "---");
    if (end > 0) i = end + 1;
  }
  let fence = false;
  let first: string | null = null;
  for (; i < lines.length; i++) {
    const line = lines[i] as string;
    if (/^\s{0,3}(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const h = plain(heading[1] as string);
      if (h !== "") return h;
    }
    if (first === null) {
      const t = plain(line);
      if (t !== "" && !/^[-=_*\s]{3,}$/.test(t) && !/^<[^>]*>$/.test(t) && !/^https?:\/\/\S+$/.test(t)) first = t;
    }
  }
  return first;
}

/** A row of a table split into cells. Quotes can hold the delimiter. */
function splitRow(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      cells.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

async function describeTable(file: string, delimiter: string): Promise<string | null> {
  const { data, size } = await readHead(file, Math.min(TABLE_SCAN_BYTES, HEAD_BYTES));
  const text = decodeText(data);
  if (text === null) return null;
  const header = text.split(/\r?\n/).find((l) => l.trim() !== "");
  if (header === undefined) return "empty table";
  const names = splitRow(header.replace(/^﻿/, ""), delimiter).filter((c) => c !== "");
  const shown = names.slice(0, MAX_COLUMNS).join(", ");
  const more = names.length > MAX_COLUMNS ? `, +${names.length - MAX_COLUMNS} more` : "";
  // Rows are counted over the file in chunks, up to a limit, so a big table is not read whole.
  const fh = await open(file, "r");
  let rows = 0;
  let read = 0;
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let lastWasBreak = true;
    while (read < TABLE_SCAN_BYTES) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, read);
      if (bytesRead === 0) break;
      for (let i = 0; i < bytesRead; i++) {
        if (chunk[i] === 0x0a) rows++;
        lastWasBreak = chunk[i] === 0x0a;
      }
      read += bytesRead;
    }
    if (!lastWasBreak) rows++;
  } finally {
    await fh.close();
  }
  const dataRows = Math.max(0, rows - 1);
  const count = read < size ? `${dataRows}+ rows` : `${dataRows} row${dataRows === 1 ? "" : "s"}`;
  return `columns: ${shown}${more} (${count})`;
}

async function describeJson(file: string): Promise<string | null> {
  const { data, size } = await readHead(file, 1024 * 1024);
  const text = decodeText(data);
  if (text === null) return null;
  if (size > data.length) return "large JSON file";
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return "JSON that does not parse";
  }
  if (Array.isArray(value)) return `array of ${value.length}`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 0) return "empty object";
    return `keys: ${keys.slice(0, MAX_KEYS).join(", ")}${keys.length > MAX_KEYS ? `, +${keys.length - MAX_KEYS} more` : ""}`;
  }
  return `a single ${value === null ? "null" : typeof value}`;
}

function pdfString(raw: string): string {
  if (raw.startsWith("<")) {
    const hex = raw.slice(1, -1).replace(/\s+/g, "");
    if (!/^[0-9A-Fa-f]*$/.test(hex) || hex.length % 2 !== 0) return "";
    const buf = Buffer.from(hex, "hex");
    return buf[0] === 0xfe && buf[1] === 0xff ? Buffer.from(buf.subarray(2, 2 + ((buf.length - 2) & ~1))).swap16().toString("utf16le") : buf.toString("latin1");
  }
  return raw
    .slice(1, -1)
    .replace(/\\([nrtbf()\\])/g, (_m, c: string) => ({ n: " ", r: " ", t: " ", b: "", f: "" })[c] ?? c)
    .replace(/\\([0-7]{1,3})/g, (_m, o: string) => String.fromCharCode(Number.parseInt(o, 8)));
}

/** Pages and title from the PDF's own text, as far as it is not packed away in compressed streams. No parser is needed, and none is trusted. */
async function describePdf(file: string): Promise<string | null> {
  const { data } = await readHead(file, PDF_BYTES);
  const text = data.toString("latin1");
  let pages = (text.match(/\/Type\s*\/Page(?![A-Za-z])/g) ?? []).length;
  if (pages === 0) {
    for (const m of text.matchAll(/\/Type\s*\/Pages[^]*?\/Count\s+(\d+)/g)) pages = Math.max(pages, Number(m[1]));
    for (const m of text.matchAll(/\/Count\s+(\d+)[^]*?\/Type\s*\/Pages/g)) pages = Math.max(pages, Number(m[1]));
  }
  const title = /\/Title\s*(\((?:\\.|[^\\)]){1,300}\)|<[0-9A-Fa-f\s]{2,600}>)/.exec(text);
  const name = title ? pdfString(title[1] as string).trim() : "";
  const parts = [pages > 0 ? `${pages} page${pages === 1 ? "" : "s"}` : "", name !== "" ? `title: ${name}` : ""].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : null;
}

/** One short line about a file, from the file alone. Null when there is nothing to say. Images and video are described by type and size elsewhere. */
export async function describeFile(file: string, kind: TreeKind, name = file): Promise<string | null> {
  try {
    if (kind === "text") {
      const { data } = await readHead(file, HEAD_BYTES);
      const text = decodeText(data);
      return text === null ? null : describeText(text);
    }
    if (kind === "table") return await describeTable(file, name.toLowerCase().endsWith(".tsv") ? "\t" : ",");
    if (kind === "json") return await describeJson(file);
    if (kind === "pdf") return await describePdf(file);
    return null;
  } catch {
    // A file that cannot be read now gets no description. The index is a guide, and the line is still there.
    return null;
  }
}
