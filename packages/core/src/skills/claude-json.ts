import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { z } from "zod";
import { withoutApiEnv } from "../claude/login";
import { FactoryError } from "../errors";
import type { ExecFn } from "../missions/firstmate/scripts";
import { runCommand } from "../run-command";

export interface ClaudeJsonDeps {
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
  bin?: string;
  model?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** The default runner: a process group of its own that stops on timeout or when the signal aborts, with the prompt on standard input. */
const runClaude: ExecFn = (file, args, o) => runCommand(file, args, { cwd: o.cwd, env: o.env, timeoutMs: o.timeoutMs, input: o.input, signal: o.signal });

/** The model's answer out of `claude -p --output-format json`. The answer is a JSON string in `result`, or an object in `structured_output`. */
function readAnswer<T>(stdout: string, schema: z.ZodType<T>): { answer: T } | { failure: string } | { cli: string } {
  let envelope: Record<string, unknown>;
  try {
    envelope = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return { failure: "the output was not JSON" };
  }
  if (envelope === null || typeof envelope !== "object") return { failure: "the output was not an object" };
  if (envelope.is_error === true) return { cli: typeof envelope.result === "string" ? envelope.result : "Claude Code reported an error" };
  let candidate: unknown = envelope.structured_output;
  if (candidate === undefined || candidate === null) {
    const text = typeof envelope.result === "string" ? envelope.result.trim() : "";
    const unfenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text)?.[1] ?? text;
    try {
      candidate = JSON.parse(unfenced);
    } catch {
      return { failure: "the answer was not JSON" };
    }
  }
  const parsed = schema.safeParse(candidate);
  return parsed.success ? { answer: parsed.data } : { failure: `the answer did not match the schema (${parsed.error.issues[0]?.path.join(".") || "root"})` };
}

function cliProblem(text: string, what: string): FactoryError {
  if (/not logged in|\/login|auth login|unauthori[sz]ed|invalid api key|authentication/i.test(text)) {
    return new FactoryError("skill-unavailable", "Claude Code is not signed in. Run `claude auth login`, then try again");
  }
  const line = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  return new FactoryError("skill-unavailable", `Claude Code could not ${what}${line ? `: ${line.slice(0, 300)}` : ""}`);
}

export interface ClaudeJsonRequest<T> extends ClaudeJsonDeps {
  system: string;
  jsonSchema: unknown;
  schema: z.ZodType<T>;
  prompt: string;
  /** What the run is for, as a verb phrase for error messages, for example "draft the skill". */
  what: string;
  /** Said after "took too long to ...". */
  tooLongHint: string;
  defaultModel: string;
  timeoutMs: number;
  /** Prefix of the empty folder the model runs in. */
  cwdPrefix: string;
}

/**
 * One headless Claude Code question with a JSON answer. The model runs without tools, settings, hooks or a session, in an empty folder, and on
 * the claude.ai subscription: the environment has the variables that would bill an API key taken out. A bad answer is asked for once more.
 */
export async function askClaudeJson<T>(req: ClaudeJsonRequest<T>): Promise<T> {
  const exec = req.exec ?? runClaude;
  const env = withoutApiEnv(req.env ?? process.env);
  const args = [
    "-p",
    "--output-format", "json",
    "--tools", "",
    "--setting-sources", "",
    "--no-session-persistence",
    "--max-turns", "3",
    "--model", req.model ?? req.defaultModel,
    "--system-prompt", req.system,
    "--json-schema", JSON.stringify(req.jsonSchema),
  ];
  const cwd = await mkdtemp(path.join(tmpdir(), req.cwdPrefix));
  try {
    let why = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const input = attempt === 0 ? req.prompt : `${req.prompt}\n\nYour last answer could not be used (${why}). Answer again with only the JSON object.`;
      const res = await exec(req.bin ?? "claude", args, { env, cwd, timeoutMs: req.timeoutMs, input, signal: req.signal });
      if (res.code === 127) throw new FactoryError("skill-unavailable", "Claude Code is not installed, or is not on the PATH of the factory server");
      if (res.code === 124) throw new FactoryError("skill-unavailable", `Claude Code took too long to ${req.what}. ${req.tooLongHint}`);
      if (res.code === 130) throw new FactoryError("skill-unavailable", "Stopped");
      const read = readAnswer(res.stdout, req.schema);
      if ("cli" in read) throw cliProblem(read.cli, req.what);
      if ("answer" in read) return read.answer;
      if (res.code !== 0) throw cliProblem(res.stderr.trim() || res.stdout, req.what);
      why = read.failure;
    }
    throw new FactoryError("skill-unavailable", `Claude Code answered in a form the factory could not read (${why}). Try again`);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
