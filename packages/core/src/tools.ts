import { stat } from "node:fs/promises";
import path from "node:path";
import { findOnPath } from "./doctor";
import type { FactoryHome } from "./home";
import { type ExecFn, nodeExec } from "./missions/firstmate/scripts";
import { firstmateRoot } from "./missions/firstmate/runner";

/**
 * The outside tools whose version the factory's parsers and scripts were written against.
 * A home remembers which versions it was last used with, so a new machine or an upgrade can say when something moved.
 */
export const TOOL_NAMES = ["node", "git", "gh", "claude", "no-mistakes", "firstmate"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** Binaries that print their version for `--version`. Node and firstmate are read some other way. */
const VERSION_FLAG: Partial<Record<ToolName, string>> = { git: "git", gh: "gh", claude: "claude", "no-mistakes": "no-mistakes" };

/**
 * The version in what a tool printed: the first number that looks like one, without a leading "v".
 * Only the first line is looked at, so a release URL or a banner on the next lines cannot be mistaken for it.
 */
export function parseVersion(text: string): string | null {
  const first = text.split("\n").find((l) => l.trim() !== "") ?? "";
  const found = /\bv?(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.+-]+)?)/.exec(first);
  return found ? (found[1] as string) : null;
}

export interface DetectOptions {
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
}

/** What is installed here right now. A tool that is not there, or whose version cannot be read, is null. */
export async function detectTools(home: FactoryHome | undefined, opts: DetectOptions = {}): Promise<Record<ToolName, string | null>> {
  const env = opts.env ?? process.env;
  const exec = opts.exec ?? nodeExec;
  const out: Record<ToolName, string | null> = { node: process.versions.node, git: null, gh: null, claude: null, "no-mistakes": null, firstmate: null };

  for (const [name, bin] of Object.entries(VERSION_FLAG) as [ToolName, string][]) {
    const found = await findOnPath(bin, env.PATH ?? "");
    if (!found) continue;
    const res = await exec(found, ["--version"], { env, timeoutMs: 10_000 });
    if (res.code === 0) out[name] = parseVersion(res.stdout);
  }

  if (home) {
    const dir = firstmateRoot(home, env);
    if (await stat(path.join(dir, ".git")).then(() => true, () => false)) {
      const git = await findOnPath("git", env.PATH ?? "");
      if (git) {
        const res = await exec(git, ["-C", dir, "rev-parse", "--short=12", "HEAD"], { env, timeoutMs: 10_000 });
        const sha = res.stdout.trim();
        if (res.code === 0 && /^[0-9a-f]{7,40}$/.test(sha)) out.firstmate = sha;
      }
    }
  }
  return out;
}

/**
 * - same: pinned, and this is the version.
 * - changed: pinned, and this is another version.
 * - missing: pinned, and it is not here.
 * - not-pinned: here, and nothing is pinned for it.
 * - absent: neither.
 */
export type ToolState = "same" | "changed" | "missing" | "not-pinned" | "absent";

export interface ToolRow {
  name: ToolName;
  pinned: string | null;
  now: string | null;
  state: ToolState;
}

export function compareTools(pinned: Record<string, string>, now: Record<ToolName, string | null>): ToolRow[] {
  return TOOL_NAMES.map((name) => {
    const p = pinned[name] ?? null;
    const n = now[name];
    const state: ToolState = p === null ? (n === null ? "absent" : "not-pinned") : n === null ? "missing" : p === n ? "same" : "changed";
    return { name, pinned: p, now: n, state };
  });
}

export async function toolReport(home: FactoryHome, opts: DetectOptions = {}): Promise<ToolRow[]> {
  return compareTools(home.manifest.tools, await detectTools(home, opts));
}

/**
 * Write down the versions in use now, in factory.json, so they travel with an export.
 * A tool that is not here keeps whatever was pinned before, so pinning on a machine that lacks one does not forget it.
 */
export async function pinTools(home: FactoryHome, opts: DetectOptions = {}): Promise<ToolRow[]> {
  const now = await detectTools(home, opts);
  const tools = { ...home.manifest.tools };
  for (const name of TOOL_NAMES) if (now[name] !== null) tools[name] = now[name] as string;
  await home.setTools(tools);
  return compareTools(tools, now);
}

/** What the rows say, as one line for `doctor`. */
export function describeDrift(rows: ToolRow[]): { status: "pass" | "warn"; detail: string } {
  const pinned = rows.filter((r) => r.pinned !== null);
  if (pinned.length === 0) return { status: "pass", detail: "No tool versions are pinned yet. `factory tools pin` records the ones in use" };
  const moved = rows.filter((r) => r.state === "changed" || r.state === "missing");
  if (moved.length === 0) return { status: "pass", detail: `${pinned.length} pinned tool${pinned.length === 1 ? "" : "s"} match` };
  const parts = moved.map((r) => (r.state === "missing" ? `${r.name} ${r.pinned} is not installed` : `${r.name} is ${r.now}, pinned ${r.pinned}`));
  return { status: "warn", detail: `${parts.join(", ")}. The factory was checked against the pinned versions, so check what changed and then run \`factory tools pin\`` };
}
