import { z } from "zod";
import { FactoryError } from "../errors";
import type { ExecFn } from "../missions/firstmate/scripts";
import { askClaudeJson } from "./claude-json";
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

/**
 * One turn of drafting a skill: the conversation goes to the local Claude Code CLI, which answers with a reply and, when it has enough to go on, the
 * whole skill. Nothing is kept and nothing is made. The model runs without tools, settings, hooks or a session, in an empty folder, and on the
 * claude.ai subscription: the environment has the variables that would bill an API key taken out.
 */
export async function generateSkillTurn(ctx: SkillsContext, scope: SkillScope, input: GenerateInput, deps: GenerateDeps = {}): Promise<GenerateResult> {
  checkInput(input);
  await assertProject(ctx, scope);
  const problems = input.draft ? skillDraftProblems(input.draft).map((e) => e.message) : [];
  const answer = await askClaudeJson({
    ...deps,
    system: GENERATOR_SYSTEM_PROMPT,
    jsonSchema: GENERATOR_SCHEMA,
    schema: Answer,
    prompt: buildPrompt(input, problems),
    what: "draft the skill",
    tooLongHint: "Try again, or ask for something smaller",
    defaultModel: DEFAULT_GENERATOR_MODEL,
    timeoutMs: deps.timeoutMs ?? GENERATE_TIMEOUT_MS,
    cwdPrefix: "sf-skill-gen-",
  });

  const reply = answer.reply.trim();
  if (!answer.draft) return { reply: reply || "Tell me a little more about what the skill should do.", draft: null };
  const draft: SkillDraftInput = { name: answer.draft.name.trim(), description: answer.draft.description.trim(), body: answer.draft.body.trim() };
  return {
    reply: reply || "Here is a draft.",
    draft: { ...draft, problems: skillDraftProblems(draft).map((e) => e.message), exists: await skillExistsInStore(ctx, scope, draft.name) },
  };
}
