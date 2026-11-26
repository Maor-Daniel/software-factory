import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** A Lavish page that is open for review, which is where the person reads a worker's plan and sends notes back. */
export interface Board {
  /** A local address, `http://127.0.0.1:<port>/session/<id>`, and nothing else. */
  url: string;
  /** The name of the page the worker made. */
  page: string;
}

/** What Lavish prints for an open page. Nothing else is ever taken for a board's address, whatever a file says. */
export const BOARD_URL = /^http:\/\/127\.0\.0\.1:\d{2,5}\/session\/[0-9a-f]{8,64}$/;

/** Lavish keeps every page it has opened, with the notes sent on it, so this reads a large file rather than refusing a long-lived one. */
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const MAX_SOURCE_BYTES = 64 * 1024;

/**
 * firstmate records each board a worker arms in `state/procevent/lavish-<id>.source`: which task owns it, and the page it listens to.
 * Arming does not open the page, so this says only which page a task armed.
 */
export function parseSource(text: string): { adapter: string | null; task: string | null; page: string | null } {
  let adapter: string | null = null;
  let task: string | null = null;
  const argv: string[] = [];
  let inArgv = false;
  for (const line of text.split("\n")) {
    if (inArgv) {
      argv.push(line);
      continue;
    }
    if (line === "argv:") {
      inArgv = true;
      continue;
    }
    const m = /^(adapter|owner_task)=(.*)$/.exec(line);
    if (m?.[1] === "adapter") adapter = m[2] ?? null;
    if (m?.[1] === "owner_task") task = m[2] ?? null;
  }
  return { adapter, task, page: argv.find((a) => path.isAbsolute(a) && a.endsWith(".html")) ?? null };
}

async function readSmall(file: string, max: number): Promise<string | null> {
  try {
    if ((await stat(file)).size > max) return null;
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * The open Lavish page a task armed, if there is one. It joins two records both tools keep themselves: firstmate's note of which page the task
 * armed, and Lavish's own list of the pages it has open and where. It does not depend on what the worker says, and it hands back an address only
 * when it is a local Lavish address, because the person is about to click it.
 */
export async function findBoard(opts: { fmHome: string; task: string; env: NodeJS.ProcessEnv }): Promise<Board | null> {
  const dir = path.join(opts.fmHome, "state", "procevent");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }

  const pages = new Set<string>();
  for (const name of names.filter((n) => /^lavish-[0-9a-f]+\.source$/.test(n))) {
    const text = await readSmall(path.join(dir, name), MAX_SOURCE_BYTES);
    if (text === null) continue;
    const source = parseSource(text);
    if (source.adapter === "lavish" && source.task === opts.task && source.page) pages.add(path.resolve(source.page));
  }
  if (pages.size === 0) return null;

  const stateDir = opts.env.LAVISH_AXI_STATE_DIR || path.join(opts.env.HOME || homedir(), ".lavish-axi");
  const text = await readSmall(path.join(stateDir, "state.json"), MAX_STATE_BYTES);
  if (text === null) return null;
  let sessions: unknown;
  try {
    sessions = (JSON.parse(text) as { sessions?: unknown } | null)?.sessions;
  } catch {
    return null;
  }
  if (typeof sessions !== "object" || sessions === null) return null;

  let best: { at: string; board: Board } | null = null;
  for (const entry of Object.values(sessions)) {
    if (typeof entry !== "object" || entry === null) continue;
    const { file, url, status, updated_at } = entry as Record<string, unknown>;
    if (status !== "open" || typeof file !== "string" || typeof url !== "string") continue;
    if (!pages.has(path.resolve(file))) continue;
    const clean = url.split(/[?#]/, 1)[0] ?? "";
    if (!BOARD_URL.test(clean)) continue;
    const at = typeof updated_at === "string" ? updated_at : "";
    if (!best || at > best.at) best = { at, board: { url: clean, page: path.basename(file) } };
  }
  return best?.board ?? null;
}
