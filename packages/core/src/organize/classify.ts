import path from "node:path";

/**
 * Which kind of file something is, from its name and, for a few text formats, a short look at its start.
 * Nothing here touches the disk: the planner reads the first few KB of a file and hands them in.
 */

export const CATEGORIES = ["Presentations", "Documents", "Spreadsheets", "Chats", "Code", "Images", "Media", "Archives", "Data", "Other"] as const;
export type Category = (typeof CATEGORIES)[number];

const BY_EXTENSION: Record<Exclude<Category, "Chats" | "Other">, string[]> = {
  Presentations: ["ppt", "pptx", "pps", "ppsx", "key", "odp", "potx"],
  Documents: ["pdf", "doc", "docx", "odt", "rtf", "txt", "md", "markdown", "pages", "tex", "epub", "dotx", "wpd"],
  Spreadsheets: ["xls", "xlsx", "xlsm", "ods", "numbers", "csv", "tsv"],
  Code: [
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "ipynb", "go", "rs", "java", "kt", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "rb", "php", "sh", "zsh", "bash", "ps1", "sql",
    "html", "htm", "css", "scss", "vue", "svelte", "lua", "r", "scala", "dart", "pl",
  ],
  Images: ["png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "heif", "bmp", "tif", "tiff", "ico", "psd", "ai", "raw", "avif"],
  Media: ["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "mp4", "mov", "mkv", "avi", "webm", "m4v", "wmv", "mpg", "mpeg"],
  Archives: ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "dmg", "iso", "zst"],
  Data: ["json", "jsonl", "ndjson", "xml", "yaml", "yml", "toml", "parquet", "db", "sqlite", "sqlite3", "log", "ini"],
};

const TABLE = new Map<string, Category>();
for (const [category, exts] of Object.entries(BY_EXTENSION)) for (const e of exts) TABLE.set(e, category as Category);

/** Formats an exported chat can come in. Only these are looked into. */
const CHAT_FORMATS = new Set(["md", "markdown", "txt", "json", "jsonl", "html", "htm"]);

const CHAT_NAME = /(?:^|[\s._-])(?:chat|chats|conversation|conversations|chatgpt|claude-chat|transcript)(?:$|[\s._-])/i;
/** The shape of an export from ChatGPT, Claude, or any tool that writes a turn per line. */
const JSON_CHAT = /"(?:chat_messages|conversation_id|mapping|messages)"\s*:/;
const HUMAN_TURN = /^[#*>\s_-]*(?:human|user|you|me)\s*\**\s*:/im;
const AI_TURN = /^[#*>\s_-]*(?:assistant|claude|chatgpt|gpt-?4?|gemini|copilot|ai)\s*\**\s*:/im;

export interface Classification {
  category: Category;
  /** One short sentence that says why, shown beside the move. */
  reason: string;
}

/** The extension without its dot, in lower case. A name that only starts with a dot has none. */
export function extensionOf(file: string): string {
  const ext = path.extname(path.basename(file)).slice(1);
  return ext.toLowerCase();
}

/** True when the start of a file looks like a conversation with an assistant that someone saved. Conservative: both sides must speak, or the JSON must be an export. */
export function looksLikeChat(relPath: string, head: Uint8Array | null): boolean {
  const ext = extensionOf(relPath);
  if (!CHAT_FORMATS.has(ext)) return false;
  const text = head === null ? "" : Buffer.from(head).toString("utf8");
  if (ext === "json" || ext === "jsonl") return JSON_CHAT.test(text) && /"(?:role|sender|author)"/.test(text);
  if (HUMAN_TURN.test(text) && AI_TURN.test(text)) return true;
  // The name alone is a hint only when the text looks like a conversation at all.
  return CHAT_NAME.test(path.basename(relPath)) && /(?:^|\n)\s*(?:human|user|assistant|claude|chatgpt)\b/i.test(text);
}

export function classify(relPath: string, head: Uint8Array | null): Classification {
  const ext = extensionOf(relPath);
  if (looksLikeChat(relPath, head)) return { category: "Chats", reason: "It reads like a saved conversation with an assistant" };
  const found = ext === "" ? undefined : TABLE.get(ext);
  if (found !== undefined) return { category: found, reason: `.${ext} is a ${found.toLowerCase()} format` };
  return { category: "Other", reason: ext === "" ? "It has no extension" : `.${ext} is not a kind the organizer knows` };
}
