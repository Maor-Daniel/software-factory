import {
  CHAT_TOOL_MODES,
  type FactoryChatService,
  type FactoryHome,
  type SkillsContext,
  deleteConversation,
  getConversation,
  listChatSkills,
  listConversations,
  readInstructions,
  readMessages,
  writeInstructions,
} from "@factory/core";
import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";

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
  })
  .strict();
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
    const run = await chat.send(await jsonBody(c, SendBody));
    return streamSSE(c, async (stream) => {
      // A closed tab ends the generation. Otherwise it would go on, and be paid for, with nobody reading it.
      stream.onAbort(() => run.abort());
      try {
        for await (const event of run.events) {
          if (stream.aborted) break;
          await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
        }
      } finally {
        run.abort();
      }
    });
  });

  // The skills a message can be run with in a project (or with no project), for the picker.
  app.get("/api/chat/skills", async (c) => {
    const project = c.req.query("project");
    return c.json({ skills: await listChatSkills(skills, project === undefined || project === "" ? null : project) });
  });

  app.get("/api/chat/conversations", async (c) => c.json({ conversations: (await listConversations(home)).filter((m) => (m.kind ?? "chat") === "chat") }));
  app.get("/api/chat/conversations/:id", async (c) => {
    const id = c.req.param("id");
    return c.json({ conversation: await getConversation(home, id), messages: await readMessages(home, id) });
  });
  app.delete("/api/chat/conversations/:id", async (c) => {
    await deleteConversation(home, c.req.param("id"));
    return c.json({ ok: true });
  });

  app.get("/api/chat/instructions", async (c) => c.json({ content: await readInstructions(home) }));
  app.put("/api/chat/instructions", async (c) => {
    const { content } = await jsonBody(c, InstructionsBody);
    await writeInstructions(home, content);
    return c.json({ content: await readInstructions(home) });
  });
}
