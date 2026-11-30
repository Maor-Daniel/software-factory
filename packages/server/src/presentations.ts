import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  BrandSelectionSchema,
  DOCUMENT_LIMITS,
  DocumentPickSchema,
  FactoryError,
  type FactoryHome,
  GATES,
  NewDeckSchema,
  type PresentationService,
  type SkillsContext,
  candidateFile,
  checkPrompt,
  deckDir,
  getDeck,
  listSkillBackups,
  readAgentPrompt,
  readDeckSkill,
  readSkillBackup,
  resetAgentPrompt,
  restoreSkillBackup,
  saveAgentPrompt,
  saveDeckSkill,
  skillHealth,
} from "@factory/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
<<<<<<< HEAD
import { viewTurn } from "./view-run";
=======
import { DECK_RUN_CSP, withBridge } from "./deck-bridge";
import { DeckTickets } from "./deck-tickets";
>>>>>>> 9beb0f4 (feat(web): working deck review, document picker and slide plan view for presentations)

export interface PresentationRoutesOptions {
  home: FactoryHome;
  presentations: PresentationService;
  skills: SkillsContext;
}

const TurnBody = z
  .object({ prompt: z.string().max(50_000).optional(), approve: z.enum(GATES).optional(), changes: z.enum(GATES).optional() })
  .strict()
  .refine((b) => !(b.approve && b.changes), "Approve or ask for changes, not both");
const ContentBody = z.object({ content: z.string().max(400_000) }).strict();
const DocumentsBody = z.object({ documents: z.array(DocumentPickSchema).max(DOCUMENT_LIMITS.count) }).strict();
const TicketBody = z.object({ path: z.string().min(1).max(300) }).strict();
const RestoreBody = z.object({ id: z.string().min(1).max(80) }).strict();

async function jsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
};
const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** Sends one file the caller has already confined to the deck. The deck is the worker's output and not trusted, so the file can do nothing in the browser. */
async function sendDeckFile(abs: string, rel: string): Promise<Response> {
  const notFound = () => new FactoryError("presentation-not-found", "There is no such file in this presentation");
  const type = MIME[path.extname(rel).toLowerCase()];
  if (!type) throw notFound();
  const info = await lstat(abs);
  if (!info.isFile() || info.size > MAX_FILE_BYTES) throw notFound();
  const headers = new Headers({
    "Content-Type": type,
    "X-Content-Type-Options": "nosniff",
    // The deck is the worker's output and not trusted: nothing in it may run, load from elsewhere or send anything out.
    "Content-Security-Policy": "sandbox; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "private, no-cache",
    "Content-Disposition": `inline; filename="${path.basename(rel).replace(/[^A-Za-z0-9._-]/g, "_")}"`,
  });
  return new Response(new Uint8Array(await readFile(abs)), { headers });
}

/** The real path of a file in a deck folder, and nothing else: no `..`, no link that leads out, no type the worker's folder could use to run something. */
async function confineDeckFile(home: FactoryHome, slug: string, rel: string): Promise<string> {
  const notFound = () => new FactoryError("presentation-not-found", "There is no such file in this presentation");
  if (rel === "" || rel.includes("\0") || path.isAbsolute(rel) || rel.split("/").some((p) => p === ".." || p.startsWith("."))) throw notFound();
  if (!MIME[path.extname(rel).toLowerCase()]) throw notFound();
  const root = await realpath(deckDir(home, slug)).catch(() => null);
  const abs = root === null ? null : await realpath(path.join(root, rel)).catch(() => null);
  if (root === null || abs === null || !abs.startsWith(root + path.sep)) throw notFound();
  return abs;
}

async function serveDeckFile(home: FactoryHome, slug: string, rel: string): Promise<Response> {
  return sendDeckFile(await confineDeckFile(home, slug, rel), rel);
}

/**
 * A deck page that runs, for the review frame. It is reached with a ticket (the frame cannot send the token) and only by GET. The page is the
 * worker's output, so it gets no origin, no network and no storage: its script can change its own slides and nothing else.
 */
async function sendRunnableDeck(abs: string, rel: string): Promise<Response> {
  const info = await lstat(abs);
  if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new FactoryError("presentation-not-found", "There is no such file in this presentation");
  const html = withBridge(await readFile(abs, "utf8"));
  return new Response(html, {
    headers: {
      "Content-Type": MIME[".html"] as string,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": DECK_RUN_CSP,
      // The page that frames it is ours, so it may be framed by us and by nobody else.
      "X-Frame-Options": "SAMEORIGIN",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "private, no-store",
      "Content-Disposition": `inline; filename="${path.basename(rel).replace(/[^A-Za-z0-9._-]/g, "_")}"`,
    },
  });
}

/**
 * Presentations: decks made with the presentation worker. A turn is streamed like a chat answer, and ends with the question the worker
 * asked (`ask`) and the deck's state. The worker's prompt and the skill it follows are edited here too.
 */
export function registerPresentationRoutes(app: Hono, opts: PresentationRoutesOptions): void {
  const { home, presentations, skills } = opts;
  const tickets = new DeckTickets();

  app.get("/api/presentations", async (c) => c.json({ decks: await presentations.list(), skill: await skillHealth(skills), working: presentations.workingNow() }));
  app.post("/api/presentations", async (c) => {
    const input = NewDeckSchema.parse(JSON.parse((await c.req.text()) || "{}"));
    return c.json({ deck: await presentations.create(input) }, 201);
  });

  // The worker's settings come before `:id` so that "worker" is never read as a deck.
  app.get("/api/presentations/worker/prompt", async (c) => c.json(await readAgentPrompt(home)));
  app.put("/api/presentations/worker/prompt", async (c) => c.json(await saveAgentPrompt(home, (await jsonBody(c, ContentBody)).content)));
  // The check on text that is not saved yet, so a warning can come before the save.
  app.post("/api/presentations/worker/prompt/check", async (c) => c.json(checkPrompt((await jsonBody(c, ContentBody)).content)));
  app.post("/api/presentations/worker/prompt/reset", async (c) => c.json(await resetAgentPrompt(home)));
  app.get("/api/presentations/worker/skill", async (c) => {
    const health = await skillHealth(skills);
    const content = health.installed ? (await readDeckSkill(skills)).content : null;
    return c.json({ health, content, backups: await listSkillBackups(home) });
  });
  app.put("/api/presentations/worker/skill", async (c) => {
    const saved = await saveDeckSkill(skills, (await jsonBody(c, ContentBody)).content);
    return c.json({ ...saved, backups: await listSkillBackups(home) });
  });
  app.get("/api/presentations/worker/skill/backups/:id", async (c) => c.json({ content: await readSkillBackup(home, c.req.param("id")) }));
  app.post("/api/presentations/worker/skill/restore", async (c) => {
    const saved = await restoreSkillBackup(skills, (await jsonBody(c, RestoreBody)).id);
    return c.json({ ...saved, content: (await readDeckSkill(skills)).content, backups: await listSkillBackups(home) });
  });

  app.get("/api/presentations/:id", async (c) => c.json(await presentations.get(c.req.param("id"))));
  app.delete("/api/presentations/:id", async (c) => {
    await presentations.remove(c.req.param("id"));
    return c.json({ ok: true });
  });

  // The brand the person edits: what it is now plus what the worker found on the site, and the choices that go back.
  app.get("/api/presentations/:id/brand", async (c) => c.json({ brand: await presentations.brand(c.req.param("id")) }));
  app.put("/api/presentations/:id/brand", async (c) => c.json(await presentations.applyBrand(c.req.param("id"), await jsonBody(c, BrandSelectionSchema))));
  // A picture the worker found on the site, by the id the brand gives it. The files live in a hidden folder, so they only come out this way.
  app.get("/api/presentations/:id/brand/candidates/*", async (c) => {
    const deck = await getDeck(home, c.req.param("id"));
    const prefix = `/api/presentations/${c.req.param("id")}/brand/candidates/`;
    let id: string;
    try {
      id = decodeURIComponent(c.req.path.slice(prefix.length));
    } catch {
      throw new FactoryError("presentation-not-found", "There is no such candidate in this presentation");
    }
    return sendDeckFile(await candidateFile(deckDir(home, deck.slug), id), id);
  });

  // The library's entries ranked for the deck's topic, and what is chosen now. `q` is what the person typed to look for something else.
  app.get("/api/presentations/:id/documents/suggest", async (c) => c.json(await presentations.suggestDocuments(c.req.param("id"), (c.req.query("q") ?? "").slice(0, 200))));
  // The chosen documents, copied into the deck. Refused while the worker is at it, like a brand edit.
  app.put("/api/presentations/:id/documents", async (c) => c.json(await presentations.saveDocuments(c.req.param("id"), (await jsonBody(c, DocumentsBody)).documents)));

  // The slide plan the worker wrote, and the person's changes to it: the order of the slides and which are in, and nothing else.
  app.get("/api/presentations/:id/plan", async (c) => c.json(await presentations.plan(c.req.param("id"))));
  app.put("/api/presentations/:id/plan", async (c) => c.json(await presentations.savePlan(c.req.param("id"), JSON.parse((await c.req.text()) || "{}"))));

  app.post("/api/presentations/:id/turn", async (c) => {
    // Everything that can be refused is refused here, with a proper status, before a stream starts.
    const run = await presentations.turn(c.req.param("id"), await jsonBody(c, TurnBody));
    // The turn belongs to the server: this stream is only a view of it. A closed tab or another page ends the view, never the work.
    return viewTurn(c, run.events);
  });

  // The turn that is running for a deck, from its first event, for a page that was closed or reloaded meanwhile. 204 when the deck is idle.
  app.get("/api/presentations/:id/events", async (c) => {
    const id = c.req.param("id");
    await getDeck(home, id);
    const events = presentations.watch(id);
    return events === null ? c.body(null, 204) : viewTurn(c, events);
  });

  // The only way to end a turn by hand. It ends the process behind it too.
  app.post("/api/presentations/:id/stop", async (c) => {
    const id = c.req.param("id");
    await getDeck(home, id);
    return c.json({ stopped: presentations.stop(id) });
  });

  // Permission to look at one deck page in a frame that can run it. The path it returns carries the ticket, because a frame sends no token.
  app.post("/api/presentations/:id/files-ticket", async (c) => {
    const deck = await getDeck(home, c.req.param("id"));
    const { path: rel } = await jsonBody(c, TicketBody);
    if (path.extname(rel).toLowerCase() !== ".html") throw new FactoryError("presentation-not-found", "There is no such file in this presentation");
    await confineDeckFile(home, deck.slug, rel);
    return c.json({ url: `/deck-view/${tickets.issue({ deck: deck.id, file: rel })}/${encodeURIComponent(path.basename(rel))}` });
  });
  app.get("/deck-view/:ticket/*", async (c) => {
    const scope = tickets.verify(c.req.param("ticket"));
    if (scope === null) return c.json({ error: "This link has expired", code: "presentation-not-found" }, 404);
    const deck = await getDeck(home, scope.deck);
    return sendRunnableDeck(await confineDeckFile(home, deck.slug, scope.file), scope.file);
  });

  app.get("/api/presentations/:id/files/*", async (c) => {
    const deck = await getDeck(home, c.req.param("id"));
    const prefix = `/api/presentations/${c.req.param("id")}/files/`;
    let rel: string;
    try {
      rel = decodeURIComponent(c.req.path.slice(prefix.length));
    } catch {
      throw new FactoryError("presentation-not-found", "There is no such file in this presentation");
    }
    return serveDeckFile(home, deck.slug, rel);
  });
}
