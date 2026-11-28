import type { GeneratedDraft, SkillScope } from "@factory/core";
import { SKILL_NAME, skillNameProblem } from "./skills-ui";

/** The server refuses more than this, so the browser stops short of it. They are the same numbers as in the core's skills/generate.ts. */
export const MAX_MESSAGES = 20;
export const MAX_CONVERSATION_BYTES = 60 * 1024;
export const MAX_MESSAGE_CHARS = 20_000;

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export type Draft = Pick<GeneratedDraft, "name" | "description" | "body">;

/** Things to try in an empty chat. */
export const EXAMPLES = [
  "Write release notes from the merged pull requests since the last tag",
  "Review a pull request for security problems before I merge it",
  "Turn a rough bug report into a reproducible issue with steps",
];

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/** The conversation as the server takes it: the newest messages that fit. The draft carries the state of the skill, so older turns can go. */
export function capMessages(messages: ChatMessage[]): ChatMessage[] {
  const kept: ChatMessage[] = [];
  let bytes = 0;
  for (let i = messages.length - 1; i >= 0 && kept.length < MAX_MESSAGES; i--) {
    const m = messages[i] as ChatMessage;
    bytes += byteLength(m.content);
    if (bytes > MAX_CONVERSATION_BYTES && kept.length > 0) break;
    kept.unshift(m);
  }
  return kept;
}

export interface GenerateRequest {
  scope: SkillScope;
  messages: ChatMessage[];
  draft: Draft | null;
}

export function buildGenerateRequest(scope: SkillScope, messages: ChatMessage[], draft: Draft | null): GenerateRequest {
  return { scope, messages: capMessages(messages), draft: draft ? { name: draft.name, description: draft.description, body: draft.body } : null };
}

/** Whether what was typed can be sent. */
export function canSend(text: string, busy: boolean): boolean {
  return !busy && text.trim() !== "" && text.length <= MAX_MESSAGE_CHARS;
}

/** The problems the server found with a name, and nothing else. A rename answers these, so they are left out once the name has changed. */
const ABOUT_THE_NAME = /^Invalid skill name|is a name that another tool manages/;

export interface Preview {
  name: string;
  nameProblem: string | null;
  description: string;
  body: string;
  /** What is wrong with the skill as the server saw it, minus what a rename has answered. */
  problems: string[];
  /** The factory already has a skill with this name. Known only for the name the server checked. */
  exists: boolean;
  canCreate: boolean;
}

/** What the preview shows, given the draft the server checked and the name as it is now (the person may have changed it). */
export function previewOf(checked: GeneratedDraft, name: string): Preview {
  const renamed = name !== checked.name;
  const nameProblem = name === "" ? "A skill needs a name" : skillNameProblem(name) ?? (SKILL_NAME.test(name) ? null : "Use only letters, digits, dots, dashes and underscores");
  const problems = renamed ? checked.problems.filter((p) => !ABOUT_THE_NAME.test(p)) : checked.problems;
  const exists = !renamed && checked.exists;
  return {
    name,
    nameProblem,
    description: checked.description,
    body: checked.body,
    problems,
    exists,
    canCreate: nameProblem === null && problems.length === 0 && !exists,
  };
}

/** SKILL.md as it will be written, for the Raw view. The factory writes the real file when the skill is made, so this is only for reading. */
export function rawSkillMd(d: Draft): string {
  const one = d.description.replace(/\s+/g, " ").trim();
  return `---\nname: ${d.name}\ndescription: ${/[:#'"]|^[-?\[{!&*|>%@`]/.test(one) ? JSON.stringify(one) : one}\n---\n\n${d.body.trim()}\n`;
}

/** The text in the chat when a turn failed. */
export function generateErrorText(message: string): string {
  return message === "Stopped" ? "Stopped. Nothing was changed." : message;
}
