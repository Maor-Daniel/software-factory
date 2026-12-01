import { mkdir } from "node:fs/promises";
import { withoutApiEnv } from "../claude/login";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { type Run, runCommand } from "../run-command";

export interface ClaudeDeps {
  home: FactoryHome;
  bin?: string;
  env?: NodeJS.ProcessEnv;
  /** Runs a command. Tests replace it so no test calls a model. */
  exec?: Run;
  timeoutMs?: number;
  model?: string;
}

export const FEATURES_READ_ONLY_TOOLS = "Read,Grep,Glob";
export const DEFAULT_MODEL = "sonnet";
export const RUN_TIMEOUT_MS = 10 * 60_000;

/** What the model's answer holds as an object, or why it cannot be used. */
export function readAnswer(stdout: string): { value: unknown; cost: number } | { failure: string } | { cli: string } {
  let env: Record<string, unknown>;
  try {
    env = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return { failure: "the output was not JSON" };
  }
  if (env === null || typeof env !== "object") return { failure: "the output was not an object" };
  if (env.is_error === true) return { cli: typeof env.result === "string" ? env.result : "Claude Code reported an error" };
  let value: unknown = env.structured_output;
  if (value === undefined || value === null) {
    const text = typeof env.result === "string" ? env.result.trim() : "";
    try {
      value = JSON.parse(/^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text)?.[1] ?? text);
    } catch {
      return { failure: "the answer was not JSON" };
    }
  }
  if (value === null || typeof value !== "object") return { failure: "the answer was not an object" };
  return { value, cost: typeof env.total_cost_usd === "number" && env.total_cost_usd >= 0 ? env.total_cost_usd : 0 };
}

export function cliProblem(text: string, what: string): string {
  if (/not logged in|\/login|auth login|unauthori[sz]ed|invalid api key|authentication/i.test(text)) return "Claude Code is not signed in. Run `claude auth login`, then retry";
  const line = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  return `Claude Code could not ${what}${line ? `: ${line.slice(0, 300)}` : ""}`;
}

export interface ReadOnlyRun {
  /** A folder name under `.local/features` where the run starts, so it never starts in the project itself. */
  scratch: string;
  checkout: string;
  system: string;
  prompt: string;
  schema: object;
  maxTurns: number;
  what: string;
  signal?: AbortSignal;
}

/**
 * One headless Claude Code run that can only read: Read, Grep and Glob on the checkout, no Bash, no Write, no network tools.
 * A rule path with two slashes is absolute, and anything else is denied, never asked about. One retry when the answer cannot be used.
 */
export async function runReadOnly(deps: ClaudeDeps, r: ReadOnlyRun): Promise<{ value: unknown; cost: number }> {
  const allowed = ["Read", "Grep", "Glob"].map((t) => `${t}(/${r.checkout}/**)`).join(" ");
  const args = [
    "-p",
    "--output-format", "json",
    "--json-schema", JSON.stringify(r.schema),
    "--permission-mode", "dontAsk",
    "--tools", FEATURES_READ_ONLY_TOOLS,
    "--allowedTools", allowed,
    "--setting-sources", "",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--max-turns", String(r.maxTurns),
    "--model", deps.model ?? DEFAULT_MODEL,
    "--add-dir", r.checkout,
    "--system-prompt", r.system,
  ];
  const scratch = deps.home.resolve(".local", "features", r.scratch);
  await mkdir(scratch, { recursive: true });
  const exec = deps.exec ?? runCommand;
  let why = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await exec(deps.bin ?? "claude", args, {
      cwd: scratch,
      env: withoutApiEnv(deps.env ?? process.env),
      timeoutMs: deps.timeoutMs ?? RUN_TIMEOUT_MS,
      input: attempt === 0 ? r.prompt : `${r.prompt}\n\nYour last answer could not be used (${why}). Answer again with only the JSON object.`,
      signal: r.signal,
    });
    if (res.code === 130) throw new FactoryError("features-unavailable", "Stopped");
    if (res.code === 127) throw new FactoryError("features-unavailable", "Claude Code is not installed, or is not on the PATH of the factory server");
    if (res.code === 124) throw new FactoryError("features-unavailable", "Claude Code took too long. Retry");
    const read = readAnswer(res.stdout);
    if ("cli" in read) throw new FactoryError("features-unavailable", cliProblem(read.cli, r.what));
    if ("value" in read) return read;
    if (res.code !== 0) throw new FactoryError("features-unavailable", cliProblem(res.stderr.trim() || res.stdout, r.what));
    why = read.failure;
  }
  throw new FactoryError("features-unavailable", `Claude Code answered in a form the factory could not use (${why}). Retry`);
}
