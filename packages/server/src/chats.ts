import type { ChatService } from "@factory/core";
import type { Context, Hono } from "hono";
import { z } from "zod";

const CreateBody = z.object({ title: z.string().max(200).optional() }).strict();
const MessageBody = z.object({ text: z.string().max(20_000) }).strict();
const TerminalBody = z.object({ chat: z.string().max(20).optional() }).strict();

async function jsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

/** Chats of a workspace entry, and Claude Code opened in the entry's working folder. They sit behind the same token and host checks as every other route. */
export function registerChatRoutes(app: Hono, opts: { chats: ChatService }): void {
  const { chats } = opts;

  app.get("/api/workspace/:entry/chats", async (c) => c.json({ chats: await chats.list(c.req.param("entry")) }));
  app.post("/api/workspace/:entry/chats", async (c) => c.json({ chat: await chats.create(c.req.param("entry"), (await jsonBody(c, CreateBody)).title) }, 201));
  app.get("/api/workspace/:entry/chats/:chat", async (c) => c.json({ chat: await chats.get(c.req.param("entry"), c.req.param("chat")) }));
  app.post("/api/workspace/:entry/chats/:chat/messages", async (c) =>
    c.json({ chat: await chats.send(c.req.param("entry"), c.req.param("chat"), (await jsonBody(c, MessageBody)).text) }, 202),
  );
  app.post("/api/workspace/:entry/chats/:chat/cancel", async (c) => c.json({ chat: await chats.cancel(c.req.param("entry"), c.req.param("chat")) }));
  app.delete("/api/workspace/:entry/chats/:chat", async (c) => {
    await chats.remove(c.req.param("entry"), c.req.param("chat"));
    return c.json({ ok: true });
  });

  // Starts Claude Code in the entry's working folder, in Terminal on a Mac. The command is returned either way, for a machine that cannot open one.
  app.post("/api/workspace/:entry/terminal", async (c) => c.json(await chats.terminal(c.req.param("entry"), (await jsonBody(c, TerminalBody)).chat)));
}
