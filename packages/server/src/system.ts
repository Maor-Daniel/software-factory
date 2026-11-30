import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { stat } from "node:fs/promises";
import {
  type DetectOptions,
  ExportBlockedError,
  type FactoryHome,
  SEARCH_SOURCES,
  exportHome,
  pinTools,
  previewExport,
  readSettings,
  toolReport,
  updateSettings,
} from "@factory/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { type Redeployer, RedeployRefused } from "./redeploy";

export interface SystemRoutesOptions {
  home: FactoryHome;
  version: string;
  /** Where to look for the outside tools. Tests point it at stand-ins. */
  tools?: DetectOptions;
  /** The folder a download is made in, inside a folder of its own. It is the system's temporary folder unless a test gives one. */
  downloadDir?: string;
  /** Redeploys this checkout. Without one the routes say it is not available, so a test or an installed package never runs git or npm. */
  redeployer?: Redeployer;
}

const SettingsBody = z
  .object({
    port: z.number().int().min(1024).max(65535).optional(),
    // Only the safer direction is accepted here. See updateSettings.
    missions: z.object({ permission_mode: z.literal("auto").optional(), real_workers_confirmed: z.literal(false).optional(), supervision: z.literal("factory").optional() }).strict().optional(),
    search: z
      .object({
        sources: z.array(z.enum(SEARCH_SOURCES)).min(1).optional(),
        sort: z.enum(["relevance", "newest"]).optional(),
        limit: z.number().int().min(1).max(50).optional(),
        include_bodies: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

async function jsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

const RedeployBody = z.object({ pull: z.boolean(), confirm: z.literal(true) }).strict();

const stamp = () => new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");

export function registerSystemRoutes(app: Hono, opts: SystemRoutesOptions): void {
  const { home } = opts;

  const settingsView = async () => {
    const s = await readSettings(home);
    return { port: s.port, missions: s.missions, search: s.search, home: home.root, version: opts.version };
  };

  app.get("/api/settings", async (c) => c.json(await settingsView()));
  app.put("/api/settings", async (c) => {
    await updateSettings(home, await jsonBody(c, SettingsBody));
    return c.json(await settingsView());
  });

  // Redeploy: bring this checkout up to date, build the UI and restart the server. The body is only two switches, never a path or a command.
  app.get("/api/system/redeploy", async (c) => {
    const r = opts.redeployer;
    if (!r) return c.json({ supported: false, reason: "Redeploy is not available here.", root: null, branch: null, upstream: null, runningCommit: null, headCommit: null, dirty: false, ahead: 0, behind: 0, bootId: "", job: null });
    return c.json(await r.status({ refresh: c.req.query("refresh") === "1" }));
  });
  app.post("/api/system/redeploy", async (c) => {
    const body = await jsonBody(c, RedeployBody);
    if (!opts.redeployer) return c.json({ error: "Redeploy is not available here.", code: "unsupported" }, 409);
    try {
      return c.json(await opts.redeployer.start({ pull: body.pull }), 202);
    } catch (err) {
      if (err instanceof RedeployRefused) return c.json({ error: err.message, code: err.code }, 409);
      throw err;
    }
  });

  app.get("/api/tools", async (c) => c.json({ rows: await toolReport(home, opts.tools) }));
  app.post("/api/tools/pin", async (c) => c.json({ rows: await pinTools(home, opts.tools) }));

  app.get("/api/export/preview", async (c) => c.json(await previewExport(home)));

  // The bundle is made in a folder of its own outside the home, streamed to the browser, and removed when the download ends.
  app.get("/api/export/bundle", async (c) => {
    const dir = await mkdtemp(path.join(opts.downloadDir ?? tmpdir(), "sf-download-"));
    const cleanup = () => rm(dir, { recursive: true, force: true });
    try {
      const out = path.join(dir, `software-factory-${stamp()}.tar.gz`);
      await exportHome(home, { out });
      const size = (await stat(out)).size;
      const stream = createReadStream(out);
      stream.once("close", () => void cleanup());
      return new Response(Readable.toWeb(stream) as ReadableStream, {
        status: 200,
        headers: {
          "Content-Type": "application/gzip",
          "Content-Length": String(size),
          "Content-Disposition": `attachment; filename="${path.basename(out)}"`,
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      await cleanup();
      if (err instanceof ExportBlockedError) return c.json({ error: err.message, code: err.code, findings: err.findings }, 409);
      throw err;
    }
  });
}
