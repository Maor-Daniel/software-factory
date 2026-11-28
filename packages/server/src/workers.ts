import { FactoryError, type WorkerService, readWorkerFile } from "@factory/core";
import type { Context, Hono } from "hono";
import { z } from "zod";

const Options = z.object({ notes: z.boolean().optional(), references: z.boolean().optional(), web: z.boolean().optional() }).strict();
const StartBody = z
  .object({
    title: z.string().max(400).optional(),
    preset: z.string().max(20).optional(),
    prompt: z.string().max(40_000),
    agent: z.string().max(200).nullable().optional(),
    skills: z.array(z.string().max(100)).max(30).optional(),
    options: Options.optional(),
  })
  .strict();

async function jsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

/** Workers of a workspace entry. They sit behind the same token and host checks as every other route. */
export function registerWorkerRoutes(app: Hono, opts: { workers: WorkerService }): void {
  const { workers } = opts;

  app.get("/api/workers/preflight", async (c) => c.json(await workers.preflight()));
  app.get("/api/workspace/:entry/workers", async (c) => c.json({ workers: await workers.list(c.req.param("entry")) }));
  app.post("/api/workspace/:entry/workers", async (c) => c.json({ worker: await workers.start(c.req.param("entry"), await jsonBody(c, StartBody)) }, 201));
  app.get("/api/workers/:id", async (c) => c.json({ worker: await workers.get(c.req.param("id")) }));
  app.post("/api/workers/:id/cancel", async (c) => c.json({ worker: await workers.cancel(c.req.param("id")) }));
  app.post("/api/workers/:id/rerun", async (c) => c.json({ worker: await workers.rerun(c.req.param("id")) }, 201));
  app.delete("/api/workers/:id", async (c) => {
    await workers.remove(c.req.param("id"));
    return c.json({ ok: true });
  });

  // A file the worker made, as a download. It is only ever text, and it is served as plain text so nothing in it runs.
  app.get("/api/workers/:id/files/*", async (c) => {
    const w = await workers.find(c.req.param("id"));
    const prefix = `/api/workers/${c.req.param("id")}/files/`;
    let rel: string;
    try {
      rel = decodeURIComponent(c.req.path.slice(prefix.length));
    } catch {
      throw new FactoryError("worker-not-found", "No such file");
    }
    const text = await readWorkerFile(workers.home, w, rel);
    const name = (rel.split("/").pop() ?? "file").replace(/[^A-Za-z0-9._-]/g, "_");
    return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" } });
  });
}
