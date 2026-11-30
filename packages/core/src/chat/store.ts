import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { z } from "zod";
import { FactoryError } from "../errors";
import { appendJsonl, atomicWrite, readJsonl } from "../fsx";
import type { FactoryHome } from "../home";
import { scanText } from "../secrets";
import { CHAT_KINDS, CHAT_TOOL_MODES, type FactoryChatMessage, type ChatMeta } from "./types";

/**
 * Conversations are machine-local (`.local/chat/`, never exported): people paste secrets into chats, and an export refuses secrets.
 * The instructions file is authored text that travels with an export, so it is scanned for secrets when saved.
 */
const CONVERSATIONS = [".local", "chat", "conversations"] as const;
const INSTRUCTIONS = ["chat", "instructions.md"] as const;
export const MAX_INSTRUCTIONS_BYTES = 100_000;

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const MetaSchema = z.object({
  id: z.string().regex(ID),
  title: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  project: z.string().nullable(),
  tools: z.enum(CHAT_TOOL_MODES),
  session_id: z.string().nullable(),
  cost_usd: z.number(),
  turns: z.number().int(),
  kind: z.enum(CHAT_KINDS).optional(),
});
const ChangeSchema = z.object({ id: z.string(), path: z.string(), outcome: z.enum(["saved", "denied", "expired", "failed"]), change: z.string().optional(), action: z.enum(["created", "edited"]).optional() });
const MessageSchema = z.object({ role: z.enum(["user", "assistant"]), text: z.string(), at: z.string(), skill: z.string().optional(), files: z.array(z.string()).optional(), changes: z.array(ChangeSchema).optional() });

export function isConversationId(id: string): boolean {
  return ID.test(id);
}

function dirOf(home: FactoryHome, id: string): string {
  if (!isConversationId(id)) throw new FactoryError("chat-not-found", "There is no such conversation");
  return home.resolve(...CONVERSATIONS, id);
}

/** A title from the first words a person typed. */
export function deriveTitle(prompt: string): string {
  const line = prompt.trim().split("\n")[0]?.trim() ?? "";
  if (line === "") return "New chat";
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}...` : line;
}

export async function createConversation(home: FactoryHome, input: { prompt: string; project: string | null; tools: ChatMeta["tools"]; kind?: ChatMeta["kind"] }): Promise<ChatMeta> {
  const now = new Date().toISOString();
  const meta: ChatMeta = {
    id: randomUUID(),
    title: deriveTitle(input.prompt),
    created_at: now,
    updated_at: now,
    project: input.project,
    tools: input.tools,
    session_id: null,
    cost_usd: 0,
    turns: 0,
    ...(input.kind && input.kind !== "chat" ? { kind: input.kind } : {}),
  };
  await saveMeta(home, meta);
  return meta;
}

export async function saveMeta(home: FactoryHome, meta: ChatMeta): Promise<void> {
  const dir = dirOf(home, meta.id);
  await mkdir(dir, { recursive: true });
  await atomicWrite(`${dir}/meta.json`, `${JSON.stringify(meta, null, 2)}\n`);
}

export async function getConversation(home: FactoryHome, id: string): Promise<ChatMeta> {
  let raw: string;
  try {
    raw = await readFile(`${dirOf(home, id)}/meta.json`, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new FactoryError("chat-not-found", "There is no such conversation");
    throw err;
  }
  const parsed = MetaSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new FactoryError("chat-not-found", "This conversation's record is damaged");
  return parsed.data;
}

export async function listConversations(home: FactoryHome): Promise<ChatMeta[]> {
  let names: string[];
  try {
    names = await readdir(home.resolve(...CONVERSATIONS));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: ChatMeta[] = [];
  for (const name of names) {
    if (!isConversationId(name)) continue;
    try {
      out.push(await getConversation(home, name));
    } catch {
      // A damaged record is left out of the list rather than hiding the others.
    }
  }
  return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

export async function deleteConversation(home: FactoryHome, id: string): Promise<void> {
  await getConversation(home, id);
  await rm(dirOf(home, id), { recursive: true, force: true });
}

export async function appendMessage(home: FactoryHome, id: string, message: FactoryChatMessage): Promise<void> {
  await appendJsonl(`${dirOf(home, id)}/messages.jsonl`, message);
}

export async function readMessages(home: FactoryHome, id: string): Promise<FactoryChatMessage[]> {
  await getConversation(home, id);
  return (await readJsonl(`${dirOf(home, id)}/messages.jsonl`, MessageSchema)).items;
}

export async function readInstructions(home: FactoryHome): Promise<string> {
  try {
    return await readFile(home.resolve(...INSTRUCTIONS), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

/** Saves the chat instructions. Text with a secret in it is refused, because this file is exported with the factory. */
export async function writeInstructions(home: FactoryHome, content: string): Promise<void> {
  if (Buffer.byteLength(content) > MAX_INSTRUCTIONS_BYTES) throw new FactoryError("chat-invalid", "The chat instructions are too long");
  const found = scanText(content);
  if (found.length > 0) {
    const where = found.map((f) => `line ${f.line} (${f.rule})`).join(", ");
    throw new FactoryError("chat-blocked", `The instructions look like they hold a secret: ${where}. They are exported with the factory, so nothing was saved.`);
  }
  await atomicWrite(home.resolve(...INSTRUCTIONS), content);
}
