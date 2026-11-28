import {
  type ChatService,
  type FactoryHome,
  type InterviewService,
  type WorkerService,
  FactoryError,
  MAX_MATERIAL_PDF_BYTES,
  addMaterial,
  listMaterial,
  removeMaterial,
  SEARCH_SOURCES,
  changeWorkspaceLinks,
  createWorkspaceEntry,
  deleteWorkspaceEntry,
  getWorkspaceEntry,
  listWorkspace,
  normalizeQuery,
  readSettings,
  searchAll,
  updateWorkspaceEntry,
} from "@factory/core";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";

const Tags = z.union([z.string().max(500), z.array(z.string().max(60)).max(30)]);
const EntryBody = z
  .object({
    title: z.string().max(400).optional(),
    directory: z.string().max(4096).nullable().optional(),
    kind: z.string().max(20).optional(),
    status: z.string().max(20).optional(),
    tags: Tags.optional(),
    notes: z.string().max(400_000).optional(),
    expected_updated_at: z.string().max(40).optional(),
  })
  .strict();
const ids = z.array(z.string().min(1).max(64)).max(50).optional();
const LinkBody = z.object({ references: ids, items: ids, projects: ids }).strict();

async function jsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

const SearchParams = z
  .object({
    q: z.string().min(1).max(200),
    sources: z.string().max(200).optional(),
    sort: z.enum(["relevance", "newest"]).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    bodies: z.enum(["0", "1"]).optional(),
  })
  .strict();

/** The Workspace notebook, and the search that looks across the whole factory. Both sit behind the same token and host checks as every other route. */
export function registerWorkspaceRoutes(app: Hono, opts: { home: FactoryHome; workers?: WorkerService; chats?: ChatService; interviews?: InterviewService }): void {
  const { home } = opts;

  app.get("/api/workspace", async (c) => c.json({ entries: await listWorkspace(home) }));
  app.post("/api/workspace", async (c) => c.json({ entry: await createWorkspaceEntry(home, await jsonBody(c, EntryBody)) }, 201));
  app.get("/api/workspace/:id", async (c) => c.json({ entry: await getWorkspaceEntry(home, c.req.param("id")) }));
  app.put("/api/workspace/:id", async (c) => c.json({ entry: await updateWorkspaceEntry(home, c.req.param("id"), await jsonBody(c, EntryBody)) }));
  app.delete("/api/workspace/:id", async (c) => {
    // Its running workers are stopped first, so none of them is writing into the folder that is removed.
    await opts.workers?.stopEntry(c.req.param("id"));
    await opts.chats?.stopEntry(c.req.param("id"));
    await opts.interviews?.stopEntry(c.req.param("id"));
    await deleteWorkspaceEntry(home, c.req.param("id"));
    return c.json({ ok: true });
  });
  app.post("/api/workspace/:id/links", async (c) => c.json({ entry: await changeWorkspaceLinks(home, c.req.param("id"), "link", await jsonBody(c, LinkBody)) }));
  app.delete("/api/workspace/:id/links", async (c) => c.json({ entry: await changeWorkspaceLinks(home, c.req.param("id"), "unlink", await jsonBody(c, LinkBody)) }));

  // The entry's material: the files its interview and its workers read.
  app.get("/api/workspace/:id/files", async (c) => {
    await getWorkspaceEntry(home, c.req.param("id"));
    return c.json({ files: await listMaterial(home, c.req.param("id")) });
  });
  app.post(
    "/api/workspace/:id/files",
    bodyLimit({ maxSize: MAX_MATERIAL_PDF_BYTES + 1024 * 1024, onError: (c) => c.json({ error: "That upload is too large", code: "workspace-invalid" }, 413) }),
    async (c) => {
      await getWorkspaceEntry(home, c.req.param("id"));
      const file = (await c.req.parseBody()).file;
      if (!(file instanceof File)) throw new FactoryError("workspace-invalid", "Send the file as a form field named file");
      return c.json({ file: await addMaterial(home, c.req.param("id"), file.name, Buffer.from(await file.arrayBuffer())) }, 201);
    },
  );
  app.delete("/api/workspace/:id/files/:name", async (c) => {
    await removeMaterial(home, c.req.param("id"), c.req.param("name"));
    return c.json({ ok: true });
  });

  app.get("/api/search", async (c) => {
    const p = SearchParams.parse(c.req.query());
    const defaults = (await readSettings(home)).search;
    const asked = p.sources === undefined ? undefined : p.sources.split(",").filter((s) => s !== "");
    // A source that is not on the list is refused, never skipped, so a typo cannot quietly search less than was asked.
    if (asked?.some((s) => !(SEARCH_SOURCES as readonly string[]).includes(s))) return c.json({ error: "Unknown search source", code: "search-invalid" }, 400);
    const query = normalizeQuery({ q: p.q, sources: asked as never, sort: p.sort, limit: p.limit, include_bodies: p.bodies === undefined ? undefined : p.bodies === "1" }, defaults);
    return c.json({ hits: await searchAll(home, query), query: { sources: query.sources, sort: query.sort, limit: query.limit, include_bodies: query.include_bodies } });
  });
}
