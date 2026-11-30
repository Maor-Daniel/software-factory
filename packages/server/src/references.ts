import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import {
  FactoryError,
  type FactoryHome,
  addFileToEntry,
  describeEntry,
  createFolderReference,
  removeFileFromEntry,
  treeFilePath,
  MAX_UPLOAD_BYTES,
  type Reference,
  captureScreenshot,
  createFileReference,
  createUrlReference,
  deleteReference,
  getReference,
  listReferences,
  referenceFilePath,
  referenceUsage,
  setReferenceThumbnail,
  sniffFile,
  updateReference,
} from "@factory/core";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";

export interface ReferenceRoutesOptions {
  home: FactoryHome;
  /** Takes a screenshot of a web address. Defaults to the browser on this machine. Tests replace it. */
  capture?: (url: string) => Promise<Buffer>;
}

const Tags = z.union([z.string().max(500), z.array(z.string().max(60)).max(30)]);
const CreateBody = z
  .object({
    url: z.string().min(1).max(2000),
    title: z.string().max(400).optional(),
    kind: z.string().max(20).optional(),
    tags: Tags.optional(),
    note: z.string().max(5000).optional(),
    capture: z.boolean().optional(),
  })
  .strict();
const FolderBody = z.object({ title: z.string().min(1).max(400), tags: Tags.optional(), note: z.string().max(5000).optional() }).strict();
const PatchBody = z
  .object({
    title: z.string().max(400).optional(),
    kind: z.string().max(20).optional(),
    tags: Tags.optional(),
    note: z.string().max(5000).optional(),
    url: z.string().min(1).max(2000).optional(),
  })
  .strict();

async function jsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * What an uploaded file is served with. The type comes from looking at the file's content again now, never from what was stored or sent,
 * and the response is locked down so that nothing in it can run: no sniffing, no scripts, no framing as a page.
 */
function fileHeaders(type: { mime: string } | null, name: string): Headers {
  const h = new Headers();
  h.set("Content-Type", type?.mime ?? "application/octet-stream");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Content-Security-Policy", "sandbox; default-src 'none'");
  h.set("Cross-Origin-Resource-Policy", "same-origin");
  h.set("Cache-Control", "private, no-cache");
  h.set("Content-Disposition", `${type ? "inline" : "attachment"}; filename="${name.replace(/[^A-Za-z0-9._-]/g, "_")}"`);
  return h;
}

async function serve(home: FactoryHome, ref: Reference, which: "file" | "thumb"): Promise<Response> {
  const rel = which === "file" ? ref.file : ref.thumb;
  if (!rel) throw new FactoryError("reference-not-found", which === "file" ? "This reference has no uploaded file" : "This reference has no thumbnail");
  const abs = referenceFilePath(home, rel);
  // A plain file only. A link could lead anywhere, and the library never makes one.
  if (!(await lstat(abs).catch(() => null))?.isFile()) throw new FactoryError("reference-not-found", "The file is not on this machine");
  const data = await readFile(abs);
  const type = sniffFile(data);
  // A thumbnail is only ever a picture the library made.
  if (which === "thumb" && type?.mime !== "image/png") throw new FactoryError("reference-not-found", "The thumbnail is not a usable image");
  return new Response(new Uint8Array(data), { status: 200, headers: fileHeaders(type, path.posix.basename(rel)) });
}

async function serveTreeFile(home: FactoryHome, id: string, rel: string | undefined): Promise<Response> {
  const abs = await treeFilePath(home, id, rel);
  if (!(await lstat(abs).catch(() => null))?.isFile()) throw new FactoryError("reference-not-found", "The file is not on this machine");
  const data = await readFile(abs);
  return new Response(new Uint8Array(data), { status: 200, headers: fileHeaders(sniffFile(data), path.basename(abs)) });
}

export function registerReferenceRoutes(app: Hono, opts: ReferenceRoutesOptions): void {
  const { home } = opts;
  const capture = opts.capture ?? ((url: string) => captureScreenshot(url));

  /** A screenshot is a nicety. When it cannot be taken the reference is still kept, and the reason is reported. */
  async function tryThumbnail(ref: Reference): Promise<{ reference: Reference; thumb_error: string | null }> {
    if (!ref.url) return { reference: ref, thumb_error: null };
    try {
      return { reference: await setReferenceThumbnail(home, ref.id, await capture(ref.url)), thumb_error: null };
    } catch (err) {
      if (!(err instanceof FactoryError)) throw err;
      return { reference: ref, thumb_error: err.message };
    }
  }

  app.get("/api/references", async (c) => c.json({ references: await listReferences(home), usage: await referenceUsage(home) }));

  app.post("/api/references", async (c) => {
    const { capture: wantShot, ...input } = await jsonBody(c, CreateBody);
    const ref = await createUrlReference(home, input);
    return c.json(wantShot === false ? { reference: ref, thumb_error: null } : await tryThumbnail(ref), 201);
  });

  app.post(
    "/api/references/upload",
    bodyLimit({
      maxSize: MAX_UPLOAD_BYTES + 1024 * 1024,
      onError: (c) => c.json({ error: "That upload is too large", code: "reference-invalid" }, 413),
    }),
    async (c) => {
      const form = await c.req.parseBody();
      const file = form.file;
      if (!(file instanceof File)) throw new FactoryError("reference-invalid", "Send the file as a form field named file");
      const ref = await createFileReference(home, {
        name: file.name,
        data: Buffer.from(await file.arrayBuffer()),
        title: text(form.title),
        kind: text(form.kind),
        tags: text(form.tags),
        note: text(form.note),
      });
      return c.json({ reference: ref }, 201);
    },
  );

  // A folder entry: made empty, then filled by uploading to a path. Folders exist only while a file is in them.
  app.post("/api/references/folder", async (c) => c.json({ reference: await createFolderReference(home, await jsonBody(c, FolderBody)) }, 201));

  app.post(
    "/api/references/:id/files",
    bodyLimit({
      maxSize: MAX_UPLOAD_BYTES + 1024 * 1024,
      onError: (c) => c.json({ error: "That upload is too large", code: "reference-invalid" }, 413),
    }),
    async (c) => {
      const form = await c.req.parseBody();
      const file = form.file;
      if (!(file instanceof File)) throw new FactoryError("reference-invalid", "Send the file as a form field named file");
      const where = text(form.path) ?? file.name;
      const added = await addFileToEntry(home, c.req.param("id"), where, Buffer.from(await file.arrayBuffer()));
      return c.json({ file: added }, 201);
    },
  );

  app.delete("/api/references/:id/files", async (c) => {
    await removeFileFromEntry(home, c.req.param("id"), c.req.query("path"));
    return c.json({ ok: true });
  });

  app.get("/api/references/:id/files", async (c) => serveTreeFile(home, c.req.param("id"), c.req.query("path")));

  /** The folders and files of an entry as they are on disk now, the same files described for a person to browse, and the index a model is handed for them. */
  app.get("/api/references/:id/tree", async (c) => {
    const ref = await getReference(home, c.req.param("id"));
    if (ref.tree !== true) throw new FactoryError("reference-invalid", "Only a folder entry has a tree");
    const { walked, catalog, index } = await describeEntry(home, ref);
    return c.json({ tree: walked.root, truncated: walked.truncated, index, catalog });
  });

  app.put("/api/references/:id", async (c) => c.json({ reference: await updateReference(home, c.req.param("id"), await jsonBody(c, PatchBody)) }));

  app.post("/api/references/:id/thumbnail", async (c) => {
    const ref = await getReference(home, c.req.param("id"));
    if (!ref.url) throw new FactoryError("reference-invalid", "Only a reference with a web address can have a screenshot taken");
    return c.json({ reference: await setReferenceThumbnail(home, ref.id, await capture(ref.url)) });
  });

  app.delete("/api/references/:id", async (c) => {
    const id = c.req.param("id");
    const ref = await getReference(home, id);
    const used = (await referenceUsage(home))[ref.id] ?? [];
    if (used.length > 0 && c.req.query("force") !== "1") {
      throw new FactoryError("reference-conflict", `${used.length === 1 ? "One item uses" : `${used.length} items use`} this reference: ${used.map((u) => u.title).join(", ")}. Delete it anyway to take it out of their briefs`);
    }
    await deleteReference(home, ref.id);
    return c.json({ ok: true });
  });

  app.get("/api/references/:id/file", async (c) => serve(home, await getReference(home, c.req.param("id")), "file"));
  app.get("/api/references/:id/thumb", async (c) => serve(home, await getReference(home, c.req.param("id")), "thumb"));
}
