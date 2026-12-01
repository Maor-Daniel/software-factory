import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { firstmateHome } from "../missions/firstmate/runner";
import { type Run, runCommand } from "../run-command";
import { PLAN_BOARD_ANSWERS, isPlanBoardKey } from "./plan-board";
import { taskIdFor } from "./types";

/** How long `lavish-axi` is given to open or resume a session. It starts its server on the first call, which takes a moment. */
const OPEN_TIMEOUT_MS = 20_000;

/** Only a Lavish server's own local session address is ever returned: the person is about to be sent there. */
const SESSION_URL = /^http:\/\/127\.0\.0\.1:\d{2,5}\/session\/[0-9a-f]{8,64}$/;

/** Where a plan scout's files are: firstmate's data folder for its task. */
export function planTaskDir(home: FactoryHome, itemId: string): string {
  return path.join(firstmateHome(home), "data", taskIdFor(itemId, "plan"));
}

/**
 * The newest HTML page the plan scout wrote, as an absolute path, or null when it wrote none.
 * Only a regular file directly in the scout's own folder counts: a link, a folder or anything that resolves outside the folder is skipped,
 * so a scout cannot point the factory at a file elsewhere on the machine.
 */
export async function findPlanPage(home: FactoryHome, itemId: string): Promise<string | null> {
  const dir = planTaskDir(home, itemId);
  let root: string;
  let names: string[];
  try {
    root = await realpath(dir);
    names = await readdir(root);
  } catch {
    return null;
  }
  let best: { file: string; mtime: number } | null = null;
  for (const name of names) {
    if (!/\.html?$/i.test(name) || name.includes("/") || name.includes("\\")) continue;
    const file = path.join(root, name);
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      if (path.dirname(await realpath(file)) !== root) continue;
      if (!best || info.mtimeMs > best.mtime) best = { file, mtime: info.mtimeMs };
    } catch {
      continue;
    }
  }
  return best?.file ?? null;
}

/** The first line of `key: value` output that `lavish-axi` prints, without the quotes it puts round a value. */
function field(output: string, key: string): string | null {
  const m = new RegExp(`^\\s*${key}:\\s*(.*)$`, "m").exec(output);
  if (!m) return null;
  const v = (m[1] ?? "").trim();
  return (v.startsWith('"') && v.endsWith('"') && v.length >= 2 ? v.slice(1, -1) : v) || null;
}

export type LavishOpen = { ok: true; url: string } | { ok: false; reason: string };

/**
 * Reads what `lavish-axi <file>` printed. A session the person ended in the browser is not reopened, and the tool says so while still
 * printing its old address, so that address is not used: the reason it gave is returned instead. Anything but a local session address is refused.
 */
export function parseLavishOutput(output: string): LavishOpen {
  const status = field(output, "status");
  const next = field(output, "next_step");
  if ((status && /ended/i.test(status)) || (next && /did not reopen/i.test(next))) {
    // Lavish's next step is written for an agent and ends with the command that forces a reopen. Only its first sentence, the refusal itself, is kept.
    const refusal = (next ?? "").replace(/\s+/g, " ").split(/\.\s/)[0]?.slice(0, 300) ?? "";
    return { ok: false, reason: refusal ? `${refusal}.` : "Lavish did not reopen this session because it was ended in the browser." };
  }
  const url = field(output, "url");
  if (url && SESSION_URL.test(url)) return { ok: true, url };
  return { ok: false, reason: "Lavish did not print a local session address for this page." };
}

export interface LavishOptions {
  /** The lavish-axi executable. Defaults to the one on the PATH. */
  bin?: string;
  run?: Run;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface BoardPrompt {
  text: string;
  /** The part of the page the person pointed at, when they pointed at one. */
  selector: string;
}

/** What `lavish-axi poll` returned: feedback from the person, or an end to listening (a closed page, a replaced listener, an error). */
export type PollResult = { kind: "feedback"; prompts: BoardPrompt[]; ended: boolean } | { kind: "stopped" };

/** Splits one row of the tool's comma separated output. A value in quotes may hold commas, and \" \\ and \n inside it are escapes. */
function splitRow(line: string): string[] {
  const cols: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quoted) {
      if (c === "\\" && i + 1 < line.length) {
        const n = line[++i] as string;
        cur += n === "n" ? "\n" : n;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      cols.push(cur);
      cur = "";
    } else cur += c;
  }
  cols.push(cur);
  return cols;
}

const MAX_PROMPTS = 20;

/**
 * What the plan board's decision form sent, as the words the person would have typed. The form (plan-board.ts) queues a `choice` prompt whose text ends with
 * `Context data: <json>`. Only a form the factory wrote is read: the schema, the task key and the one of three answers all have to be right, and anything else is left as it was.
 */
function formAnswerText(prompt: string): string | null {
  const at = prompt.indexOf("Context data:");
  if (at < 0) return null;
  let data: unknown;
  try {
    data = JSON.parse(prompt.slice(at + "Context data:".length).trim());
  } catch {
    return null;
  }
  const d = data as { schema?: unknown; question?: unknown; selection?: unknown; note?: unknown } | null;
  if (!d || d.schema !== "fm-bearings-answer.v1" || typeof d.question !== "string" || !isPlanBoardKey(d.question)) return null;
  if (!(PLAN_BOARD_ANSWERS as readonly unknown[]).includes(d.selection)) return null;
  const note = typeof d.note === "string" ? d.note.trim() : "";
  if (d.selection === "approve") return "approved";
  const lead = d.selection === "changes" ? "Changes requested" : "Question about the plan";
  return note ? `${lead}: ${note}` : lead;
}

const MAX_PROMPT_CHARS = 2000;

/**
 * Reads what `lavish-axi poll` printed. Only a result that says it is feedback and has a prompt table is read as feedback, and nothing is guessed:
 * anything else ends the listening, so output this does not understand can never approve a plan.
 */
export function parsePollOutput(output: string): PollResult {
  if (field(output, "status") !== "feedback") return { kind: "stopped" };
  const ended = /^\s*session_ended:\s*true\s*$/m.test(output);
  const lines = output.split("\n");
  const header = lines.findIndex((l) => /^\s*prompts\[\d+\]\{[^}]*\}:\s*$/.test(l));
  const prompts: BoardPrompt[] = [];
  if (header >= 0) {
    for (const line of lines.slice(header + 1)) {
      if (!/^\s{2,}\S/.test(line) || prompts.length >= MAX_PROMPTS) break;
      const cols = splitRow(line.trim());
      const fromForm = (cols[3] ?? "").trim() === "choice" ? formAnswerText(cols[1] ?? "") : null;
      const text = (fromForm ?? (cols[1] ?? "").trim()).slice(0, MAX_PROMPT_CHARS);
      if (text) prompts.push({ text, selector: fromForm ? "" : (cols[2] ?? "").trim().slice(0, 200) });
    }
  }
  return { kind: "feedback", prompts, ended };
}

/**
 * The data of every `tracked-batch` prompt a poll returned, as parsed JSON and nothing more: the caller checks it against what it stored.
 * A board queues its final answer with a short label and the data as the prompt's own `data`, which Lavish writes after the label as `Context data:` and the JSON, the same shape the plan form uses.
 * The data is read from the first such tail, and a text that carries its own tail as well is read the same way. A row of another tag, one without that tail and one whose tail is not JSON are skipped.
 */
export function parseBatchRows(output: string, limit = 20): unknown[] {
  return parseFormRows(output, ["tracked-batch"], limit);
}

/**
 * The JSON object or array at the start of `text`, and nothing after it.
 * Lavish's own page script appends `Context data:` and the data, pretty printed, to the text of every prompt that carries data. A prompt whose text already ended in the same tail
 * therefore holds the data twice, and parsing everything after the first marker would fail on the second copy, so only the first value is read.
 */
function leadingJson(text: string): unknown {
  const s = text.trimStart();
  if (s[0] !== "{" && s[0] !== "[") throw new SyntaxError("no JSON value");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return JSON.parse(s.slice(0, i + 1));
  }
  throw new SyntaxError("unterminated JSON value");
}

/** Like `parseBatchRows`, for a board that queues more than one kind of form: the data of every row whose tag is one of `tags`, in the order the poll gave them. */
export function parseFormRows(output: string, tags: readonly string[], limit = 20): unknown[] {
  if (field(output, "status") !== "feedback") return [];
  const lines = output.split("\n");
  const header = lines.findIndex((l) => /^\s*prompts\[\d+\]\{[^}]*\}:\s*$/.test(l));
  if (header < 0) return [];
  const out: unknown[] = [];
  for (const line of lines.slice(header + 1)) {
    if (!/^\s{2,}\S/.test(line) || out.length >= limit) break;
    const cols = splitRow(line.trim());
    if (!tags.includes((cols[3] ?? "").trim())) continue;
    const prompt = cols[1] ?? "";
    const at = prompt.indexOf("Context data:");
    if (at < 0) continue;
    try {
      out.push(leadingJson(prompt.slice(at + "Context data:".length)));
    } catch {
      // not a form the factory wrote
    }
  }
  return out;
}

/** Whether the person only said "approved". Anything with more in it, or pointed at part of the page, is feedback, never an approval. */
export function isApproval(prompts: BoardPrompt[]): boolean {
  return prompts.length === 1 && (prompts[0]?.selector ?? "") === "" && /^(approved?|lgtm)[.!\s]*$/i.test(prompts[0]?.text ?? "");
}

/** The person's comments as one block of text for the scout that revises the plan. */
export function feedbackText(prompts: BoardPrompt[]): string {
  return prompts.map((p) => (p.selector ? `- About "${p.selector}": ${p.text}` : `- ${p.text}`)).join("\n");
}

/** How long one wait for feedback may last before it is asked again. */
const POLL_TIMEOUT_MS = 50 * 60_000;

/**
 * Waits for the person's feedback on a page. The factory is the one listening, so it takes the place of any other listener, and a wait it started
 * earlier ends with that. `reply` is shown on the page as the answer to the feedback that was just handled.
 */
export function pollPlanPage(file: string, opts: LavishOptions = {}, reply?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const run = opts.run ?? runCommand;
  const args = ["poll", file, "--owner", "software-factory", "--takeover", ...(reply ? ["--agent-reply", reply] : [])];
  return run(opts.bin ?? "lavish-axi", args, { env: opts.env, timeoutMs: opts.timeoutMs ?? POLL_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
}

/** Shows a reply on the page without waiting for more feedback. Best effort: a page that was closed has nobody to show it to. */
export async function replyOnPlanPage(file: string, message: string, opts: LavishOptions = {}): Promise<void> {
  const run = opts.run ?? runCommand;
  await run(opts.bin ?? "lavish-axi", ["reply", file, "--agent-reply", message], { env: opts.env, timeoutMs: OPEN_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
}

/** Starts or resumes the Lavish session for a page, never forcing a reopen, and returns its local address. */
export async function openInLavish(file: string, opts: LavishOptions = {}): Promise<string> {
  const run = opts.run ?? runCommand;
  const res = await run(opts.bin ?? "lavish-axi", [file], { env: opts.env, timeoutMs: opts.timeoutMs ?? OPEN_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  const parsed = parseLavishOutput(res.stdout);
  if (!parsed.ok) {
    if (res.code !== 0 && !res.stdout.trim()) throw new FactoryError("mission-failed", `lavish-axi failed: ${res.stderr.trim().slice(0, 300) || `exit ${res.code}`}`);
    throw new FactoryError("pipeline-invalid", parsed.reason);
  }
  return parsed.url;
}
