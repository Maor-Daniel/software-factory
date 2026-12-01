import {
  type DreamerService,
  type FactoryHome,
  PromoteSchema,
  checkDreamerPrompt,
  readDreamerPrompt,
  resetDreamerPrompt,
  saveDreamerPrompt,
} from "@factory/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { viewTurn } from "./view-run";

export interface DreamerRoutesOptions {
  home: FactoryHome;
  dreamer: DreamerService;
}

const TurnBody = z.object({ prompt: z.string().max(50_000) }).strict();
const ContentBody = z.object({ content: z.string().max(400_000) }).strict();

async function jsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

/**
 * Dreamer: ideas shaped through a guided conversation. A turn is streamed like a chat answer and ends with the question the worker asked
 * (`ask`) and the dream's new state (`dream`). Nothing is created in the pipeline except by `promote`, which is a person's click.
 */
export function registerDreamerRoutes(app: Hono, opts: DreamerRoutesOptions): void {
  const { home, dreamer } = opts;

  app.get("/api/dreams", async (c) => c.json({ dreams: await dreamer.list(), working: dreamer.workingNow() }));
  app.post("/api/dreams", async (c) => {
    await jsonBody(c, z.object({}).strict());
    return c.json(await dreamer.create(), 201);
  });

  // The worker's prompt comes before `:id` so that "worker" is never read as a dream.
  app.get("/api/dreams/worker/prompt", async (c) => c.json(await readDreamerPrompt(home)));
  app.put("/api/dreams/worker/prompt", async (c) => c.json(await saveDreamerPrompt(home, (await jsonBody(c, ContentBody)).content)));
  // The check on text that is not saved yet, so a warning can come before the save.
  app.post("/api/dreams/worker/prompt/check", async (c) => c.json(checkDreamerPrompt((await jsonBody(c, ContentBody)).content)));
  app.post("/api/dreams/worker/prompt/reset", async (c) => c.json(await resetDreamerPrompt(home)));

  app.get("/api/dreams/:id", async (c) => c.json(await dreamer.get(c.req.param("id"))));
  app.delete("/api/dreams/:id", async (c) => {
    await dreamer.remove(c.req.param("id"));
    return c.json({ ok: true });
  });
  // The person's own edit of the brief. The body is checked by the service against the brief's shape.
  app.put("/api/dreams/:id/brief", async (c) => {
    const raw = await c.req.text();
    return c.json(await dreamer.saveBrief(c.req.param("id"), raw.trim() === "" ? {} : JSON.parse(raw)));
  });

  app.post("/api/dreams/:id/turn", async (c) => {
    // Everything that can be refused is refused here, with a proper status, before a stream starts.
    const run = await dreamer.turn(c.req.param("id"), await jsonBody(c, TurnBody));
    // The turn belongs to the server: this stream is only a view of it. A closed tab or another page ends the view, never the work.
    return viewTurn(c, run.events);
  });

  // The turn that is running for a dream, from its first event, for a page that was closed or reloaded meanwhile. 204 when it is idle.
  app.get("/api/dreams/:id/events", async (c) => {
    const id = c.req.param("id");
    await dreamer.get(id);
    const events = dreamer.watch(id);
    return events === null ? c.body(null, 204) : viewTurn(c, events);
  });

  // The only way to end a turn by hand. It ends the process behind it too.
  app.post("/api/dreams/:id/stop", async (c) => {
    const id = c.req.param("id");
    await dreamer.get(id);
    return c.json({ stopped: dreamer.stop(id) });
  });

  app.post("/api/dreams/:id/promote", async (c) => {
    const result = await dreamer.promote(c.req.param("id"), await jsonBody(c, PromoteSchema));
    return c.json(result, result.created ? 201 : 200);
  });
}
