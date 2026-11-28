import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { firstmateHome } from "../missions/firstmate/runner";
import { type Run, runCommand } from "../run-command";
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
