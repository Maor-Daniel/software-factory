import { type InterviewService, PatchBriefSchema } from "@factory/core";
import type { Context, Hono } from "hono";
import { z } from "zod";

const StartBody = z
  .object({ agent: z.string().max(200).nullable().optional(), skills: z.array(z.string().max(100)).max(30).optional(), goal: z.string().max(10_000).optional() })
  .strict();
const AnswerBody = z.object({ text: z.string().max(10_000).optional(), picks: z.array(z.string().max(500)).max(10).optional() }).strict();

async function jsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

/** Interviews of a workspace entry. They sit behind the same token and host checks as every other route. A turn runs in the background and the page follows `interview.updated`. */
export function registerInterviewRoutes(app: Hono, opts: { interviews: InterviewService }): void {
  const { interviews } = opts;
  const id = (c: Context) => c.req.param("id") ?? "";

  app.get("/api/workspace/:entry/interviews", async (c) => c.json({ interviews: await interviews.list(c.req.param("entry") ?? "") }));
  app.post("/api/workspace/:entry/interviews", async (c) => c.json({ interview: await interviews.start(c.req.param("entry") ?? "", await jsonBody(c, StartBody)) }, 201));
  app.get("/api/interviews/:id", async (c) => c.json({ interview: await interviews.get(id(c)) }));
  app.post("/api/interviews/:id/answer", async (c) => c.json({ interview: await interviews.answer(id(c), await jsonBody(c, AnswerBody)) }, 202));
  app.post("/api/interviews/:id/retry", async (c) => c.json({ interview: await interviews.retry(id(c)) }, 202));
  app.put("/api/interviews/:id/brief", async (c) => c.json({ interview: await interviews.editBrief(id(c), await jsonBody(c, PatchBriefSchema)) }));
  app.post("/api/interviews/:id/cancel", async (c) => c.json({ interview: await interviews.cancel(id(c)) }));
  app.post("/api/interviews/:id/finish", async (c) => c.json(await interviews.finish(id(c)), 201));
  app.delete("/api/interviews/:id", async (c) => {
    await interviews.remove(id(c));
    return c.json({ ok: true });
  });
}
