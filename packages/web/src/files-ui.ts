export type DiffPart = { kind: "same" | "add" | "del"; text: string };

/** Words and the spaces between them, so a diff can mark one changed word and leave the rest of a sentence alone. */
const tokens = (text: string): string[] => text.match(/\s+|[^\s]+/g) ?? [];

/** Above this many token pairs the exact diff is too slow for a page: the change is shown as one block removed and one added. */
const LIMIT = 4_000_000;

/**
 * A word-level diff of two texts, for a person who reads prose and should not have to read a patch. Pure: the same two texts always give
 * the same parts, and putting the parts together as `same + add` gives the new text and `same + del` the old.
 */
export function wordDiff(before: string, after: string): DiffPart[] {
  if (before === after) return before === "" ? [] : [{ kind: "same", text: before }];
  const a = tokens(before);
  const b = tokens(after);
  // What both ends share is never compared: most edits touch the middle of a long text.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const out: DiffPart[] = [];
  const push = (kind: DiffPart["kind"], text: string) => {
    if (text === "") return;
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ kind, text });
  };
  push("same", a.slice(0, head).join(""));
  if (midA.length * midB.length > LIMIT) {
    push("del", midA.join(""));
    push("add", midB.join(""));
  } else {
    // Longest common subsequence, then walked forward.
    const w = midB.length + 1;
    const table = new Uint32Array((midA.length + 1) * w);
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        table[i * w + j] = midA[i] === midB[j] ? (table[(i + 1) * w + j + 1] as number) + 1 : Math.max(table[(i + 1) * w + j] as number, table[i * w + j + 1] as number);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        push("same", midA[i] as string);
        i++;
        j++;
      } else if ((table[(i + 1) * w + j] as number) >= (table[i * w + j + 1] as number)) push("del", midA[i++] as string);
      else push("add", midB[j++] as string);
    }
    while (i < midA.length) push("del", midA[i++] as string);
    while (j < midB.length) push("add", midB[j++] as string);
  }
  push("same", a.slice(a.length - tail).join(""));
  return out;
}

/** How many words were added and removed, for the line above a diff. */
export function diffSummary(parts: DiffPart[]): { added: number; removed: number } {
  const count = (kind: DiffPart["kind"]) => parts.filter((p) => p.kind === kind).reduce((n, p) => n + (p.text.match(/[^\s]+/g)?.length ?? 0), 0);
  return { added: count("add"), removed: count("del") };
}

export const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
export const parentOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** The folders leading to a path, each with the path that opens it. The first is the project itself. */
export function crumbs(p: string): { name: string; path: string }[] {
  const parts = p === "" ? [] : p.split("/");
  return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join("/") }));
}

/** A new file's path from where the person is and the name they typed, or the problem with the name. */
export function newFilePath(folder: string, typed: string): { path: string } | { problem: string } {
  const name = typed.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (name === "") return { problem: "Type a name for the file" };
  if (name.split("/").some((seg) => seg === ".." || seg === "." || seg === "")) return { problem: "Use a name like notes.md or docs/notes.md, without .. or empty parts" };
  return { path: folder === "" ? name : `${folder}/${name}` };
}

/** The sentence on an approval card, in words a person who does not read code can judge. No tool names. */
export function approvalTitle(a: { tool: "Write" | "Edit"; path: string; exists: boolean }): string {
  if (a.tool === "Edit") return `Claude wants to change ${a.path}`;
  return a.exists ? `Claude wants to replace ${a.path} with new content` : `Claude wants to create ${a.path}`;
}

export const OUTCOME_TEXT = { saved: "Saved", denied: "Not saved", expired: "No answer, so not saved", failed: "Could not be saved" } as const;

/** The address of a workspace's Files page with one file open. */
export const fileHref = (project: string, file: string): string => `#/w/${encodeURIComponent(project)}/files?file=${encodeURIComponent(file)}`;

/** The file an address asks to open, if it carries one. */
export function fileFromHash(hash: string): string | null {
  const query = hash.split("?")[1];
  return query === undefined ? null : new URLSearchParams(query).get("file");
}

/** Where the Files page leaves the files a person picked, for the chat to pick up. Per project, and read once. */
const attachKey = (project: string) => `factory:attach:${project}`;
export function handOffFiles(project: string, files: string[]): void {
  try {
    sessionStorage.setItem(attachKey(project), JSON.stringify(files));
  } catch {
    // Private windows can refuse storage: the person can still attach from the chat itself.
  }
}
export function takeHandedOffFiles(project: string): string[] {
  try {
    const raw = sessionStorage.getItem(attachKey(project));
    sessionStorage.removeItem(attachKey(project));
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((f): f is string => typeof f === "string").slice(0, 10) : [];
  } catch {
    return [];
  }
}

/**
 * A long diff cut down to what a person needs: the changes, and a little around each. Long stretches of unchanged text become an
 * ellipsis, so one edited word in a long file does not ask the person to read the whole file.
 */
export function collapseDiff(parts: DiffPart[], context = 120): DiffPart[] {
  if (parts.length < 2) return parts;
  return parts.map((p, i) => {
    if (p.kind !== "same" || p.text.length <= context * 2 + 40) return p;
    // Cut at a space, never inside a word.
    const start = p.text.slice(0, context).replace(/\s+\S*$/, "").trimEnd();
    const end = p.text.slice(-context).replace(/^\S*\s+/, "").trimStart();
    // Before the first change only its end matters, after the last only its start, and between two changes both.
    const text = i === 0 ? `... ${end}` : i === parts.length - 1 ? `${start} ...` : `${start}\n...\n${end}`;
    return { kind: "same", text };
  });
}
