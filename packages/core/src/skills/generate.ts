import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { withoutApiEnv } from "../claude/login";
import { FactoryError } from "../errors";
import type { ExecFn } from "../missions/firstmate/scripts";
import { runCommand } from "../run-command";
import { type SkillDraftInput, skillDraftProblems, skillExistsInStore } from "./author";
import { GENERATOR_SCHEMA, GENERATOR_SYSTEM_PROMPT } from "./generator-prompt";
import { assertProject } from "./internal";
import type { SkillScope, SkillsContext } from "./scope";

/** The most the browser may send in one turn. The conversation is sent whole every time, so it is capped instead of growing. */
export const MAX_MESSAGES = 20;
export const MAX_CONVERSATION_BYTES = 60 * 1024;
export const GENERATE_TIMEOUT_MS = 120_000;
export const DEFAULT_GENERATOR_MODEL = "sonnet";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface GenerateInput {
  /** The whole conversation so far. The last message is the person's. */
  messages: ChatMessage[];
  /** The skill as it stands, when there is one. The next answer changes this skill instead of starting over. */
  draft?: SkillDraftInput | null;
}

/** A skill the model wrote, and what is wrong with it as a skill, so the preview can say so before anything is made. */
export interface GeneratedDraft extends SkillDraftInput {
  problems: string[];
  /** The factory already has a skill with this name. */
  exists: boolean;
}

export interface GenerateResult {
  reply: string;
  /** Null when the model needs an answer first. */
  draft: GeneratedDraft | null;
}

/** One turn of the conversation. Tests and the server hand this around, so no test has to call a model. */
export type SkillGenerator = (scope: SkillScope, input: GenerateInput, signal?: AbortSignal) => Promise<GenerateResult>;

export interface GenerateDeps {
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
  bin?: string;
  model?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const Answer = z.object({
  reply: z.string(),
  draft: z.object({ name: z.string(), description: z.string(), body: z.string() }).nullish(),
});
type Answer = z.infer<typeof Answer>;

/** The default runner: a process group of its own that stops on timeout or when the signal aborts, with the prompt on standard input. */
const runClaude: ExecFn = (file, args, o) => runCommand(file, args, { cwd: o.cwd, env: o.env, timeoutMs: o.timeoutMs, input: o.input, signal: o.signal });

function checkInput(input: GenerateInput): void {
  const { messages } = input;
  if (messages.length === 0) throw new FactoryError("skill-invalid", "Say what the skill should do");
  if (messages.length > MAX_MESSAGES) throw new FactoryError("skill-invalid", `A conversation can have at most ${MAX_MESSAGES} messages. Create the skill, or start a new one`);
  if (messages[messages.length - 1]?.role !== "user") throw new FactoryError("skill-invalid", "The last message has to be the person's");
  if (messages.some((m) => m.content.trim() === "")) throw new FactoryError("skill-invalid", "A message cannot be empty");
  if (messages.reduce((n, m) => n + Buffer.byteLength(m.content), 0) > MAX_CONVERSATION_BYTES) {
    throw new FactoryError("skill-invalid", `The conversation is longer than ${MAX_CONVERSATION_BYTES / 1024} KiB. Create the skill, or start a new one`);
  }
}

function buildPrompt(input: GenerateInput, problems: string[]): string {
  const parts = ["<conversation>", ...input.messages.map((m) => `[${m.role}]\n${m.content.trim()}\n`), "</conversation>", ""];
  if (input.draft) {
    const d = input.draft;
    parts.push("<current_draft>", `name: ${d.name}`, `description: ${d.description}`, "body:", d.body, "</current_draft>", "");
    if (problems.length > 0) parts.push("<draft_problems>", ...problems.map((p) => `- ${p}`), "</draft_problems>", "");
  }
  parts.push("Answer the last [user] message with the JSON object.");
  return parts.join("\n");
}

/** The model's answer out of `claude -p --output-format json`. The answer is a JSON string in `result`, or an object in `structured_output`. */
function readAnswer(stdout: string): { answer: Answer } | { failure: string } | { cli: string } {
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
  const parsed = Answer.safeParse(candidate);
  return parsed.success ? { answer: parsed.data } : { failure: `the answer did not match the schema (${parsed.error.issues[0]?.path.join(".") || "root"})` };
}

function cliProblem(text: string): FactoryError {
  if (/not logged in|\/login|auth login|unauthori[sz]ed|invalid api key|authentication/i.test(text)) {
    return new FactoryError("skill-unavailable", "Claude Code is not signed in. Run `claude auth login`, then try again");
  }
  const line = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  return new FactoryError("skill-unavailable", `Claude Code could not draft the skill${line ? `: ${line.slice(0, 300)}` : ""}`);
}

/**
 * One turn of drafting a skill: the conversation goes to the local Claude Code CLI, which answers with a reply and, when it has enough to go on, the
 * whole skill. Nothing is kept and nothing is made. The model runs without tools, settings, hooks or a session, in an empty folder, and on the
 * claude.ai subscription: the environment has the variables that would bill an API key taken out.
 */
export async function generateSkillTurn(ctx: SkillsContext, scope: SkillScope, input: GenerateInput, deps: GenerateDeps = {}): Promise<GenerateResult> {
  checkInput(input);
  await assertProject(ctx, scope);
  const exec = deps.exec ?? runClaude;
  const env = withoutApiEnv(deps.env ?? process.env);
  const problems = input.draft ? skillDraftProblems(input.draft).map((e) => e.message) : [];
  const args = [
    "-p",
    "--output-format", "json",
    "--tools", "",
    "--setting-sources", "",
    "--no-session-persistence",
    "--max-turns", "3",
    "--model", deps.model ?? DEFAULT_GENERATOR_MODEL,
    "--system-prompt", GENERATOR_SYSTEM_PROMPT,
    "--json-schema", JSON.stringify(GENERATOR_SCHEMA),
  ];

  const cwd = await mkdtemp(path.join(tmpdir(), "sf-skill-gen-"));
  try {
    const ask = (prompt: string) => exec(deps.bin ?? "claude", args, { env, cwd, timeoutMs: deps.timeoutMs ?? GENERATE_TIMEOUT_MS, input: prompt, signal: deps.signal });
    const prompt = buildPrompt(input, problems);
    let answer: Answer | null = null;
    let why = "";
    for (let attempt = 0; attempt < 2 && answer === null; attempt++) {
      const res = await ask(attempt === 0 ? prompt : `${prompt}\n\nYour last answer could not be used (${why}). Answer again with only the JSON object.`);
      if (res.code === 127) throw new FactoryError("skill-unavailable", "Claude Code is not installed, or is not on the PATH of the factory server");
      if (res.code === 124) throw new FactoryError("skill-unavailable", "Claude Code took too long to draft the skill. Try again, or ask for something smaller");
      if (res.code === 130) throw new FactoryError("skill-unavailable", "Stopped");
      const read = readAnswer(res.stdout);
      if ("cli" in read) throw cliProblem(read.cli);
      if ("answer" in read) {
        answer = read.answer;
      } else if (res.code !== 0) {
        throw cliProblem(res.stderr.trim() || res.stdout);
      } else {
        why = read.failure;
      }
    }
    if (answer === null) throw new FactoryError("skill-unavailable", `Claude Code answered in a form the factory could not read (${why}). Try again`);

    const reply = answer.reply.trim();
    if (!answer.draft) return { reply: reply || "Tell me a little more about what the skill should do.", draft: null };
    const draft: SkillDraftInput = { name: answer.draft.name.trim(), description: answer.draft.description.trim(), body: answer.draft.body.trim() };
    return {
      reply: reply || "Here is a draft.",
      draft: { ...draft, problems: skillDraftProblems(draft).map((e) => e.message), exists: await skillExistsInStore(ctx, scope, draft.name) },
    };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
