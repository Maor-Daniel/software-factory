import {
  type ErrorCode,
  FactoryError,
  type FactoryHome,
  GLOBAL_SCOPE,
  type SkillScope,
  type SkillsContext,
  adoptSkill,
  defaultGlobalSkillsDir,
  deleteSkill,
  getSkillDetail,
  installSkill,
  inventory,
  listProjects,
  listReferences,
  listUnmappedProjects,
  planInstall,
  runDoctor,
  saveSkillMd,
  uninstallSkill,
} from "@factory/core";
import { Hono } from "hono";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { ZodError, z } from "zod";
import { EventHub } from "./events";
import { bearerAuth, hostOriginGuard } from "./guard";
import { serveWeb } from "./static";

export interface AppOptions {
  home: FactoryHome;
  token: string;
  /** Host header values that are ours, e.g. "127.0.0.1:4400". Read per request. */
  allowedHosts: string[];
  hub?: EventHub;
  /** Directory with the built web UI. Omit to serve the API only. */
  webRoot?: string;
  /** The agent's global skill folder. Defaults to ~/.claude/skills (or $CLAUDE_CONFIG_DIR/skills). */
  globalSkillsDir?: string;
  version?: string;
}

const STATUS: Partial<Record<ErrorCode, 404 | 409>> = {
  "skill-not-found": 404,
  "home-missing": 404,
  "skill-conflict": 409,
  "skill-exists": 409,
};

const SaveBody = z.object({ content: z.string() }).strict();
const InstallBody = z.object({ overwrite: z.boolean().optional() }).strict();
const UninstallBody = z.object({ force: z.boolean().optional() }).strict();

async function body<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

export function createApp(opts: AppOptions): Hono {
  const { home } = opts;
  const hub = opts.hub ?? new EventHub();
  const ctx: SkillsContext = { home, globalDir: opts.globalSkillsDir ?? defaultGlobalSkillsDir() };
  const app = new Hono();

  app.use("*", hostOriginGuard(() => opts.allowedHosts));
  app.use("/api/*", bearerAuth(opts.token));

  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      version: opts.version ?? "0.0.0",
      factory_id: home.manifest.id,
      schema_version: home.manifest.schema_version,
    }),
  );

  app.get("/api/doctor", async (c) => c.json(await runDoctor(home)));

  app.get("/api/projects", async (c) =>
    c.json({ projects: await listProjects(home), unmapped: await listUnmappedProjects(home) }),
  );

  app.get("/api/references", async (c) => c.json({ references: await listReferences(home) }));

  // ---- skills ---------------------------------------------------------------
  const scopeOf = (c: Context): SkillScope => {
    const project = c.req.param("project");
    return project ? { kind: "project", project } : GLOBAL_SCOPE;
  };
  const nameOf = (c: Context): string => c.req.param("name") ?? "";

  app.get("/api/skills", async (c) => c.json(await inventory(ctx)));

  for (const base of ["/api/skills/global/:name", "/api/projects/:project/skills/:name"]) {
    app.get(base, async (c) => c.json(await getSkillDetail(ctx, scopeOf(c), nameOf(c))));

    app.put(base, async (c) => {
      const { content } = await body(c, SaveBody);
      await saveSkillMd(ctx, scopeOf(c), nameOf(c), content);
      return c.json(await getSkillDetail(ctx, scopeOf(c), nameOf(c)));
    });

    app.delete(base, async (c) => {
      await deleteSkill(ctx, scopeOf(c), nameOf(c));
      return c.json({ ok: true });
    });

    // Dry run: what installing would do. Never writes.
    app.post(`${base}/plan`, async (c) => c.json(await planInstall(ctx, scopeOf(c), nameOf(c))));

    app.post(`${base}/install`, async (c) => {
      const { overwrite } = await body(c, InstallBody);
      return c.json(await installSkill(ctx, scopeOf(c), nameOf(c), { overwrite }));
    });

    app.post(`${base}/uninstall`, async (c) => {
      const { force } = await body(c, UninstallBody);
      return c.json(await uninstallSkill(ctx, scopeOf(c), nameOf(c), { force }));
    });

    app.post(`${base}/adopt`, async (c) => c.json(await adoptSkill(ctx, scopeOf(c), nameOf(c))));
  }

  // Server-Sent Events. EventSource cannot send an Authorization header, so the UI reads this with
  // fetch() and a streaming body instead.
  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      const unsubscribe = hub.subscribe((event) => {
        void stream.writeSSE({ event: event.type, data: JSON.stringify(event.data ?? null) });
      });
      stream.onAbort(unsubscribe);
      await stream.writeSSE({ event: "ready", data: "{}" });
      while (!stream.aborted) {
        await stream.sleep(15_000);
        if (!stream.aborted) await stream.writeSSE({ event: "ping", data: "{}" });
      }
    }),
  );

  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  app.onError((err, c) => {
    if (err instanceof FactoryError) return c.json({ error: err.message, code: err.code }, STATUS[err.code] ?? 400);
    if (err instanceof ZodError || err instanceof SyntaxError) {
      return c.json({ error: "invalid request body" }, 400);
    }
    console.error(err);
    return c.json({ error: "internal error" }, 500);
  });

  if (opts.webRoot) app.use("*", serveWeb(opts.webRoot));
  return app;
}
