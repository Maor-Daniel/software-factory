/**
 * Markdown for reading, not a full CommonMark. It covers what skills, agents and instructions are written in: headings, paragraphs,
 * lists, code, quotes, tables, links, emphasis and the frontmatter at the top. It makes a tree of plain data, and the screen draws that
 * tree with React, so nothing in a file can add markup, a script or a style to the page. HTML in a file is shown as the text it is,
 * and a picture is shown as its description, because the page must not fetch an address a file mentions.
 */

export type Inline =
  | { t: "text"; text: string }
  | { t: "code"; text: string }
  | { t: "strong"; children: Inline[] }
  | { t: "em"; children: Inline[] }
  | { t: "del"; children: Inline[] }
  | { t: "link"; href: string; children: Inline[] };

export type Align = "left" | "center" | "right" | null;

export type Block =
  | { t: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; children: Inline[] }
  | { t: "paragraph"; children: Inline[] }
  | { t: "code"; lang: string; text: string }
  | { t: "quote"; blocks: Block[] }
  | { t: "list"; ordered: boolean; start: number; items: Block[][] }
  | { t: "rule" }
  | { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { t: "frontmatter"; entries: { key: string; value: string }[] };

/** Only these kinds of address become links. Anything else, such as javascript: or data:, is shown as the text it was. */
export function safeHref(href: string): string | null {
  const trimmed = href.trim();
  if (trimmed === "" || /[\s\u0000-\u001f]/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:" ? url.href : null;
  } catch {
    return null;
  }
}

const ESCAPABLE = "\\`*_{}[]()#+-.!|~<>";

/** Find the closing delimiter that matches an opening one at `from`, skipping what is escaped or inside code. Null when there is none. */
function findClose(text: string, from: number, delim: string): number {
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "`") {
      const run = /^`+/.exec(text.slice(i))?.[0] as string;
      const end = text.indexOf(run, i + run.length);
      if (end === -1) {
        i += run.length - 1;
        continue;
      }
      i = end + run.length - 1;
      continue;
    }
    if (text.startsWith(delim, i)) {
      const run = /^(.)\1*/.exec(text.slice(i))?.[0].length ?? 1;
      // Looking for a single mark, a doubled one is a strong mark of its own, so it is stepped over whole.
      if (delim.length === 1 && run >= 2) {
        i += run - 1;
        continue;
      }
      // At the end of *** the strong mark is the last two, because the emphasis inside closes first.
      return delim.length === 2 && run === 3 ? i + 1 : i;
    }
  }
  return -1;
}

/** The end of the [text](address) that opens at `open`: where the ] is, matching brackets inside. Null when it is not a link. */
function findLink(text: string, open: number): { close: number; href: string; end: number } | null {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]" && --depth === 0) {
      if (text[i + 1] !== "(") return null;
      const m = /^\(\s*(<[^>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/.exec(text.slice(i + 1));
      if (!m) return null;
      const raw = m[1] as string;
      return { close: i, href: raw.startsWith("<") ? raw.slice(1, -1) : raw, end: i + 1 + m[0].length };
    }
  }
  return null;
}

const MAX_NESTING = 12;

/** **strong**, __strong__, ~~deleted~~, *emphasis* and _emphasis_ that open at `i`, or null when what is there is only a character. */
function tryEmphasis(text: string, i: number, depth: number): { node: Inline; end: number } | null {
  for (const [delim, kind] of [["**", "strong"], ["__", "strong"], ["~~", "del"], ["*", "em"], ["_", "em"]] as const) {
    if (!text.startsWith(delim, i)) continue;
    const prev = text[i - 1] ?? " ";
    const after = text[i + delim.length] ?? " ";
    // An opening mark needs a word right after it, and a _ inside a word, like snake_case, is just a character.
    if (/\s/.test(after) || (delim.includes("_") && /[A-Za-z0-9]/.test(prev))) return null;
    const close = findClose(text, i + delim.length, delim);
    if (close === -1 || close === i + delim.length || /\s/.test(text[close - 1] ?? " ")) return null;
    if (delim.includes("_") && /[A-Za-z0-9]/.test(text[close + delim.length] ?? " ")) return null;
    return { node: { t: kind, children: parseInline(text.slice(i + delim.length, close), depth + 1) }, end: close + delim.length };
  }
  return null;
}

export function parseInline(text: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => {
    if (buf !== "") out.push({ t: "text", text: buf });
    buf = "";
  };
  if (depth > MAX_NESTING) return [{ t: "text", text }];

  for (let i = 0; i < text.length; ) {
    const c = text[i] as string;

    if (c === "\\" && i + 1 < text.length && ESCAPABLE.includes(text[i + 1] as string)) {
      buf += text[i + 1];
      i += 2;
      continue;
    }

    if (c === "`") {
      const run = /^`+/.exec(text.slice(i))?.[0] as string;
      const end = text.indexOf(run, i + run.length);
      if (end !== -1 && text[end + run.length] !== "`") {
        flush();
        const inner = text.slice(i + run.length, end).replace(/\n/g, " ");
        out.push({ t: "code", text: inner.length > 2 && inner.startsWith(" ") && inner.endsWith(" ") ? inner.slice(1, -1) : inner });
        i = end + run.length;
        continue;
      }
      buf += run;
      i += run.length;
      continue;
    }

    // A picture is shown as what it is called. The page never fetches an address that a file names.
    if (c === "!" && text[i + 1] === "[") {
      const link = findLink(text, i + 1);
      if (link) {
        flush();
        const alt = text.slice(i + 2, link.close).trim();
        out.push({ t: "text", text: alt === "" ? "[image]" : `[image: ${alt}]` });
        i = link.end;
        continue;
      }
    }

    if (c === "[") {
      const link = findLink(text, i);
      if (link) {
        flush();
        const inner = parseInline(text.slice(i + 1, link.close), depth + 1);
        const href = safeHref(link.href);
        if (href) out.push({ t: "link", href, children: inner });
        else out.push(...inner);
        i = link.end;
        continue;
      }
    }

    if (c === "<") {
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(text.slice(i));
      if (auto) {
        flush();
        const href = safeHref(auto[1] as string);
        out.push(href ? { t: "link", href, children: [{ t: "text", text: auto[1] as string }] } : { t: "text", text: auto[0] });
        i += auto[0].length;
        continue;
      }
    }

    const emphasis = tryEmphasis(text, i, depth);
    if (emphasis) {
      flush();
      out.push(emphasis.node);
      i = emphasis.end;
      continue;
    }

    buf += c;
    i++;
  }
  flush();
  return out;
}

// ---- blocks -----------------------------------------------------------------------------------------------------------

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])( +|$)(.*)$/;
const TABLE_ROW = /^\s*\|?.*\|.*$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i] as string;
    if (c === "\\" && trimmed[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (c === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += c;
  }
  cells.push(cell.trim());
  return cells;
}

function startsBlock(line: string): boolean {
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || /^ {0,3}>/.test(line) || ITEM.test(line);
}

const indentOf = (line: string) => /^ */.exec(line)?.[0].length ?? 0;

function parseFrontmatter(lines: string[]): { block: Block; rest: number } | null {
  if (lines[0] !== "---") return null;
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === "---");
  if (end === -1) return null;
  const entries: { key: string; value: string }[] = [];
  for (const line of lines.slice(1, end)) {
    const m = /^([A-Za-z0-9_-]+):\s?(.*)$/.exec(line);
    if (m) entries.push({ key: m[1] as string, value: (m[2] as string).replace(/^(['"])(.*)\1$/, "$2") });
    else if (/^\s+\S/.test(line) && entries.length > 0) (entries[entries.length - 1] as { value: string }).value += ` ${line.trim()}`;
  }
  return { block: { t: "frontmatter", entries }, rest: end + 1 };
}

export function parseBlocks(lines: string[], depth = 0): Block[] {
  const blocks: Block[] = [];
  if (depth > MAX_NESTING) return [{ t: "paragraph", children: [{ t: "text", text: lines.join("\n") }] }];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.trim() === "") {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1] as string;
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${mark[0] === "`" ? "`" : "~"}{${mark.length},}\\s*$`).test(lines[i] as string)) body.push(lines[i++] as string);
      i++;
      blocks.push({ t: "code", lang: (fence[2] as string).slice(0, 30), text: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ t: "heading", level: (heading[1] as string).length as 1, children: parseInline((heading[2] ?? "").trim()) });
      i++;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ t: "rule" });
      i++;
      continue;
    }

    if (/^ {0,3}>/.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i] as string)) inner.push((lines[i++] as string).replace(/^ {0,3}> ?/, ""));
      blocks.push({ t: "quote", blocks: parseBlocks(inner, depth + 1) });
      continue;
    }

    const item = ITEM.exec(line);
    if (item) {
      const ordered = /\d/.test(item[2] as string);
      const baseIndent = (item[1] as string).length;
      // A different bullet, or a . where there was a ), starts another list.
      const kind = (marker: string) => (ordered ? marker.slice(-1) : marker);
      const listKind = kind(item[2] as string);
      const items: Block[][] = [];
      const start = ordered ? Number.parseInt(item[2] as string, 10) : 1;
      while (i < lines.length) {
        const m = ITEM.exec(lines[i] as string);
        if (!m || (m[1] as string).length !== baseIndent || /\d/.test(m[2] as string) !== ordered || kind(m[2] as string) !== listKind) break;
        const contentIndent = baseIndent + (m[2] as string).length + Math.max(1, (m[3] as string).length);
        const content: string[] = [m[4] as string];
        i++;
        while (i < lines.length) {
          const next = lines[i] as string;
          if (next.trim() === "") {
            // A blank line stays in the item only when what follows it is still indented under it.
            const after = lines.slice(i + 1).find((l) => l.trim() !== "");
            if (after !== undefined && indentOf(after) >= contentIndent) {
              content.push("");
              i++;
              continue;
            }
            break;
          }
          if (indentOf(next) >= contentIndent) {
            content.push(next.slice(contentIndent));
            i++;
          } else if (indentOf(next) > baseIndent && !startsBlock(next)) {
            content.push(next.trim());
            i++;
          } else if (!startsBlock(next) && content[content.length - 1] !== "" && !ITEM.test(next)) {
            content.push(next.trim()); // a line that carries on the paragraph, with no indent
            i++;
          } else break;
        }
        items.push(parseBlocks(content, depth + 1));
        while (i < lines.length && (lines[i] as string).trim() === "" && ITEM.test(lines.slice(i + 1).find((l) => l.trim() !== "") ?? "")) i++;
      }
      blocks.push({ t: "list", ordered, start, items });
      continue;
    }

    if (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1] as string) && (lines[i + 1] as string).includes("-")) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1] as string).map((c): Align => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : null));
      if (head.length === align.length) {
        i += 2;
        const rows: Inline[][][] = [];
        while (i < lines.length && (lines[i] as string).trim() !== "" && (lines[i] as string).includes("|")) {
          const cells = splitRow(lines[i++] as string);
          rows.push(head.map((_, c) => parseInline(cells[c] ?? "")));
        }
        blocks.push({ t: "table", align, head: head.map((h) => parseInline(h)), rows });
        continue;
      }
    }

    // A paragraph runs until a blank line or the start of another block.
    const text: string[] = [line.trim()];
    i++;
    while (i < lines.length && (lines[i] as string).trim() !== "" && !startsBlock(lines[i] as string)) text.push((lines[i++] as string).trim());
    blocks.push({ t: "paragraph", children: parseInline(text.join(" ")) });
  }
  return blocks;
}

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n");
  const front = parseFrontmatter(lines);
  return front ? [front.block, ...parseBlocks(lines.slice(front.rest))] : parseBlocks(lines);
}
