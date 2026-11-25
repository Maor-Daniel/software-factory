import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FactoryHome } from "./home";
import { readEvents } from "./ledger";
import { listProjects } from "./projects";
import { listReferences } from "./references";

export interface ReindexResult {
  projects: number;
  references: number;
  events: number;
}

export function indexPath(home: FactoryHome): string {
  return home.resolve(".cache", "index.sqlite");
}

/**
 * Rebuild the SQLite index from the files, the source of truth. The index is disposable: it lives in
 * .cache/, is never exported, and can be deleted at any time.
 */
export async function reindex(home: FactoryHome): Promise<ReindexResult> {
  const [projects, references, events] = await Promise.all([
    listProjects(home),
    listReferences(home),
    readEvents(home),
  ]);

  const file = indexPath(home);
  await mkdir(path.dirname(file), { recursive: true });
  await rm(file, { force: true });

  const db = new DatabaseSync(file);
  let began = false;
  try {
    db.exec(`
      CREATE TABLE projects (name TEXT PRIMARY KEY, remote TEXT NOT NULL, default_branch TEXT NOT NULL, delivery_mode TEXT NOT NULL);
      CREATE TABLE refs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, url TEXT, file TEXT, tags TEXT NOT NULL, note TEXT NOT NULL, captured_at TEXT NOT NULL);
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, type TEXT NOT NULL, project TEXT, item TEXT, data TEXT NOT NULL);
      CREATE INDEX events_project_ts ON events (project, ts);
    `);
    db.exec("BEGIN");
    began = true;
    const insProject = db.prepare("INSERT INTO projects VALUES (?, ?, ?, ?)");
    for (const p of projects) insProject.run(p.name, p.remote, p.default_branch, p.delivery_mode);
    const insRef = db.prepare("INSERT INTO refs VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const r of references) {
      insRef.run(r.id, r.kind, r.title, r.url ?? null, r.file ?? null, JSON.stringify(r.tags), r.note, r.captured_at);
    }
    const insEvent = db.prepare("INSERT INTO events (ts, type, project, item, data) VALUES (?, ?, ?, ?, ?)");
    for (const e of events) insEvent.run(e.ts, e.type, e.project ?? null, e.item ?? null, JSON.stringify(e.data));
    db.exec("COMMIT");
  } catch (err) {
    if (began) db.exec("ROLLBACK");
    throw err;
  } finally {
    db.close();
  }
  return { projects: projects.length, references: references.length, events: events.length };
}
