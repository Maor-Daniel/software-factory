import { execFile } from "node:child_process";
import {
  ChangeLog,
  FactoryError,
  type FactoryHome,
  deleteWorkspaceFile,
  getLocalPaths,
  listFolder,
  readMedia,
  readWorkspaceFile,
  resolveInside,
  searchFiles,
  writeWorkspaceFile,
} from "@factory/core";
import type { Context, Hono } from "hono";
import { z } from "zod";

export type OpenMode = "open" | "reveal";

export interface FilesRoutesOptions {
  home: FactoryHome;
  /** What was changed by Claude, and the earlier versions for Undo. Shares the chat's own log. */
  changes: ChangeLog;
  /** Shows a file in the system's file manager, or opens it with the app the system picks. Tests replace it so no window opens. */
  opener?: (mode: OpenMode, abs: string) => Promise<void>;
}

/** Plain text types that open in an editor or viewer and run nothing. Scripts and launchers (.command, .bat, .ps1, .desktop, .webloc and the like) are not here. */
const OPENABLE_TEXT = new Set(["txt", "text", "log", "json", "jsonc", "yaml", "yml", "toml", "csv", "tsv", "xml", "ini", "cfg", "conf", "ts", "tsx", "js", "jsx", "mjs", "cjs", "css", "scss", "py", "rb", "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "cs", "php", "sql", "diff", "patch", "lock"]);

const SaveBody = z.object({ path: z.string().min(1).max(2000), content: z.string(), expect_hash: z.string().max(100).nullable() }).strict();
const OpenBody = z.object({ path: z.string().max(2000), mode: z.enum(["open", "reveal"]) }).strict();

async function jsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

/** The default way to show a file: the system's own command. Arguments are passed as an array, so a file name is never a command. */
export const systemOpener = (mode: OpenMode, abs: string): Promise<void> => {
  const [cmd, args]: [string, string[]] =
    process.platform === "darwin" ? ["open", mode === "reveal" ? ["-R", abs] : [abs]]
    : process.platform === "win32" ? ["explorer", mode === "reveal" ? [`/select,${abs}`] : [abs]]
    : ["xdg-open", [mode === "reveal" ? abs.slice(0, abs.lastIndexOf("/")) || "/" : abs]];
  return new Promise((resolve, reject) => execFile(cmd, args, { windowsHide: true }, (err) => (err ? reject(new FactoryError("file-invalid", "The system could not open that file here")) : resolve())));
};

/** A workspace's files: look, open, edit, create, delete, and undo what Claude changed. Every path is checked against the project's real folder. */
export function registerFileRoutes(app: Hono, opts: FilesRoutesOptions): void {
  const { home, changes } = opts;
  const opener = opts.opener ?? systemOpener;

  /** The project's checkout. A workspace with none has no files to show. */
  async function rootOf(c: Context): Promise<string> {
    const project = c.req.param("project") as string;
    const root = (await getLocalPaths(home))[project];
    if (!root) throw new FactoryError("file-not-found", `${project} has no checkout on this machine. Map it on the Projects page first`);
    return root;
  }

  app.get("/api/files/:project/list", async (c) => {
    const root = await rootOf(c);
    const listing = await listFolder(root, c.req.query("path") ?? "", { showHidden: c.req.query("hidden") === "1" });
    return c.json({ ...listing, changed: await changes.latestByPath(root) });
  });

  app.get("/api/files/:project/file", async (c) => c.json({ file: await readWorkspaceFile(await rootOf(c), c.req.query("path") ?? "") }));

  // A picture or PDF, for the viewer. The page fetches it with the token and shows it from a blob, so it carries a policy that allows nothing.
  app.get("/api/files/:project/media", async (c) => {
    const { data, mime } = await readMedia(await rootOf(c), c.req.query("path") ?? "");
    return c.body(new Uint8Array(data), 200, { "Content-Type": mime, "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'", "X-Content-Type-Options": "nosniff" });
  });

  app.get("/api/files/:project/search", async (c) => c.json({ files: await searchFiles(await rootOf(c), (c.req.query("q") ?? "").slice(0, 200)) }));

  app.put("/api/files/:project/file", async (c) => {
    const body = await jsonBody(c, SaveBody);
    return c.json(await writeWorkspaceFile(await rootOf(c), body.path, body.content, body.expect_hash));
  });

  app.delete("/api/files/:project/file", async (c) => {
    await deleteWorkspaceFile(await rootOf(c), c.req.query("path") ?? "", c.req.query("hash") ?? null);
    return c.json({ ok: true });
  });

  app.post("/api/files/:project/open", async (c) => {
    const root = await rootOf(c);
    const body = await jsonBody(c, OpenBody);
    const at = await resolveInside(root, body.path, { allowProtected: body.mode === "reveal" });
    // Showing a file in the file manager is always safe. Opening one runs whatever app the system picks, so only what the viewer itself shows is opened.
    if (body.mode === "open") {
      const view = await readWorkspaceFile(root, at.rel);
      const ext = view.name.includes(".") ? view.name.slice(view.name.lastIndexOf(".") + 1).toLowerCase() : "";
      const safe = view.kind === "markdown" || view.kind === "image" || view.kind === "pdf" || (view.kind === "text" && OPENABLE_TEXT.has(ext));
      if (!safe) throw new FactoryError("file-blocked", "That kind of file is not opened from here. Show it in the folder instead");
    }
    await opener(body.mode, at.abs);
    return c.json({ ok: true });
  });

  app.post("/api/files/:project/changes/:id/undo", async (c) => c.json({ change: await changes.undo(await rootOf(c), c.req.param("id")) }));
}
