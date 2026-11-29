import type { ProgramService } from "@factory/core";
import type { Context, Hono } from "hono";
import { z } from "zod";

const CreateBody = z.object({ project: z.string(), title: z.string(), goal: z.string(), context: z.string().max(20_000).optional() }).strict();
const UpdateBody = z
  .object({ version: z.number().int(), title: z.string().optional(), goal: z.string().optional(), max_running: z.number().int().min(1).max(10).optional(), context: z.string().max(20_000).optional() })
  .strict();
const ChunksBody = z.object({ version: z.number().int(), chunks: z.array(z.unknown()).max(12) }).strict();
const VersionBody = z.object({ version: z.number().int() }).strict();

async function jsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

/** Programs: a big change broken into connected chunks. Behind the same token and host checks as every other route. */
export function registerProgramRoutes(app: Hono, opts: { programs: ProgramService }): void {
  const { programs } = opts;
  const id = (c: Context) => c.req.param("id") ?? "";

  app.get("/api/programs", async (c) => c.json({ programs: await programs.list(c.req.query("project") || undefined) }));
  app.post("/api/programs", async (c) => c.json(await programs.create(await jsonBody(c, CreateBody)), 201));
  app.get("/api/programs/:id", async (c) => c.json(await programs.get(id(c))));
  app.put("/api/programs/:id", async (c) => {
    const { version, ...patch } = await jsonBody(c, UpdateBody);
    return c.json(await programs.update(id(c), version, patch));
  });
  app.put("/api/programs/:id/chunks", async (c) => {
    const { version, chunks } = await jsonBody(c, ChunksBody);
    return c.json(await programs.saveChunks(id(c), version, chunks));
  });
  app.post("/api/programs/:id/approve", async (c) => c.json(await programs.approve(id(c), (await jsonBody(c, VersionBody)).version)));
  app.post("/api/programs/:id/decompose", async (c) => c.json(await programs.decompose(id(c))));
  app.post("/api/programs/:id/replan", async (c) => c.json(await programs.replan(id(c))));
  app.post("/api/programs/:id/chunks/:chunk/launch", async (c) => c.json(await programs.launch(id(c), c.req.param("chunk") ?? "")));
  app.post("/api/programs/:id/chunks/:chunk/relaunch", async (c) => c.json(await programs.relaunch(id(c), c.req.param("chunk") ?? "")));
  app.post("/api/programs/:id/launch-ready", async (c) => c.json(await programs.launchAllReady(id(c))));
  app.delete("/api/programs/:id", async (c) => {
    await programs.remove(id(c));
    return c.json({ ok: true });
  });
}
