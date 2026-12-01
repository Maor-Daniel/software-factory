import type { FeaturesService } from "@factory/core";
import type { Context, Hono } from "hono";
import { z } from "zod";

const IdsBody = z.object({ ids: z.array(z.string().max(80)).max(200) }).strict();
/** `intent` is whether the critiquer first asks what the person is trying to achieve (the default) or reviews at once on a goal it assumes. */
const RunBody = z.object({ ids: z.array(z.string().max(80)).max(200), intent: z.enum(["ask", "skip"]).optional() }).strict();
const EditBody = z.object({ title: z.string().max(200).optional(), remove: z.boolean().optional() }).strict();

async function jsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

/**
 * The feature critiquer: detect the features of a project, ask what the person is trying to achieve, review the ticked ones, show the critique on a Lavish board.
 * The person's answers and their picks both come from the board, which the service listens for. There is no route that creates a pipeline item or sets an intent: they come only from a form of the board.
 * Behind the same token and host checks as every other route.
 */
export function registerFeatureRoutes(app: Hono, opts: { features: FeaturesService }): void {
  const { features } = opts;
  const project = (c: Context) => c.req.param("project") ?? "";

  app.get("/api/features/:project", async (c) => c.json(await features.state(project(c))));
  app.post("/api/features/:project/detect", async (c) => c.json(await features.detect(project(c)), 202));
  app.put("/api/features/:project/selection", async (c) => c.json(await features.select(project(c), (await jsonBody(c, IdsBody)).ids)));
  app.put("/api/features/:project/features/:feature", async (c) => c.json(await features.edit(project(c), c.req.param("feature") ?? "", await jsonBody(c, EditBody))));
  app.post("/api/features/:project/runs", async (c) => {
    const body = await jsonBody(c, RunBody);
    return c.json(await features.critique(project(c), body.ids, { intent: body.intent }), 201);
  });
  app.get("/api/features/:project/runs/:run", async (c) => c.json(await features.getRun(project(c), c.req.param("run") ?? "")));
  app.post("/api/features/:project/runs/:run/stop", async (c) => c.json({ stopped: features.stop(c.req.param("run") ?? "") }));
  app.post("/api/features/:project/runs/:run/retry/:feature", async (c) => c.json(await features.retry(project(c), c.req.param("run") ?? "", c.req.param("feature") ?? "")));
  app.post("/api/features/:project/runs/:run/intent/skip", async (c) => c.json(await features.skipIntent(project(c), c.req.param("run") ?? "")));
  app.post("/api/features/:project/runs/:run/intent/retry", async (c) => c.json(await features.retryIntent(project(c), c.req.param("run") ?? "")));
  app.post("/api/features/:project/runs/:run/board", async (c) => c.json(await features.openBoard(project(c), c.req.param("run") ?? "")));
}
