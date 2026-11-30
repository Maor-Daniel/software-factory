import {
  CHAT_TOOL_MODES,
  type FactoryChatService,
  type FactoryHome,
  type SkillsContext,
  FactoryError,
  deleteConversation,
  getConversation,
  listChatSkills,
  listConversations,
  readInstructions,
  readMessages,
  writeInstructions,
} from "@factory/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { viewTurn } from "./view-run";

export interface ChatRoutesOptions {
  home: FactoryHome;
  chat: FactoryChatService;
  /** Where skills live, for the picker. */
  skills: SkillsContext;
}

const SendBody = z
  .object({
    conversation: z.string().min(1).max(100).optional(),
    prompt: z.string().min(1).max(50_000),
    project: z.string().min(1).max(100).nullable().optional(),
    tools: z.enum(CHAT_TOOL_MODES).optional(),
    skill: z.string().min(1).max(100).optional(),
    files: z.array(z.string().min(1).max(1000)).max(10).optional(),
  })
  .strict();
const AnswerBody = z.object({ decision: z.enum(["allow", "deny"]) }).strict();
const InstructionsBody = z.object({ content: z.string().max(200_000) }).strict();

async function jsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

/**
 * Chat: one streamed answer per POST, and the conversations kept from earlier ones.
 * The answer is Server-Sent Events over a POST, read by the page with fetch (EventSource can neither POST nor send the token).
 */
export function registerChatRoutes(app: Hono, opts: ChatRoutesOptions): void {
  const { home, chat, skills } = opts;

  app.post("/api/chat", async (c) => {
    // Everything that can be refused is refused here, with a proper status, before a stream starts.
    const run = await chat.start(await jsonBody(c, SendBody));
    // The turn belongs to the server: this stream is only a view of it. A closed tab or another page ends the view, never the work.
    return viewTurn(c, run.events);
  });

  // The turn that is running for a conversation, from its first event, for a page that was closed or reloaded meanwhile. 204 when it is idle.
  app.get("/api/chat/conversations/:id/events", async (c) => {
    const id = c.req.param("id");
    await getConversation(home, id);
    const events = chat.watch(id);
    return events === null ? c.body(null, 204) : viewTurn(c, events);
  });

  // The person's answer to a change Claude asked to make. A file that changed since it was proposed is refused (409), never saved over.
  app.post("/api/chat/conversations/:id/approvals/:approval", async (c) => {
    const id = c.req.param("id");
    await getConversation(home, id);
    const { decision } = await jsonBody(c, AnswerBody);
    await chat.approvals.resolve(id, c.req.param("approval"), decision);
    return c.json({ ok: true });
  });

  // The only way to end a turn by hand. It ends the process behind it too.
  app.post("/api/chat/conversations/:id/stop", async (c) => {
    const id = c.req.param("id");
    await getConversation(home, id);
    return c.json({ stopped: chat.stop(id) });
  });

  // The skills a message can be run with in a project (or with no project), for the picker.
  app.get("/api/chat/skills", async (c) => {
    const project = c.req.query("project");
    return c.json({ skills: await listChatSkills(skills, project === undefined || project === "" ? null : project) });
  });

  app.get("/api/chat/conversations", async (c) => {
    const working = chat.workingNow();
    const conversations = (await listConversations(home)).filter((m) => (m.kind ?? "chat") === "chat");
    return c.json({ conversations: conversations.map((m) => ({ ...m, working: working[m.id] ?? null })) });
  });
  app.get("/api/chat/conversations/:id", async (c) => {
    const id = c.req.param("id");
    return c.json({ conversation: await getConversation(home, id), working: chat.working(id), messages: await readMessages(home, id), approvals: chat.approvals.pending(id) });
  });
  app.delete("/api/chat/conversations/:id", async (c) => {
    const id = c.req.param("id");
    if (chat.working(id) !== null) throw new FactoryError("chat-busy", "This conversation is still answering. Stop it first");
    await deleteConversation(home, id);
    return c.json({ ok: true });
  });

  app.get("/api/chat/instructions", async (c) => c.json({ content: await readInstructions(home) }));
  app.put("/api/chat/instructions", async (c) => {
    const { content } = await jsonBody(c, InstructionsBody);
    await writeInstructions(home, content);
    return c.json({ content: await readInstructions(home) });
  });
}
