import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { FactoryHome } from "../home";
import type { CiRun } from "./github";

/**
 * The runs GitHub last reported, so the screen opens at once and GitHub is asked at most now and then.
 * It has a file of its own in .cache, because the main index is thrown away and rebuilt, and it is never exported.
 * Losing it only costs one fetch.
 */
export function activityCachePath(home: FactoryHome): string {
  return home.resolve(".cache", "activity.sqlite");
}

/** Newer runs than this are kept for a repository. */
export const KEEP_RUNS = 300;

export interface SyncRow {
  repo: string;
  fetched_at: string | null;
  error_reason: string | null;
  error_message: string | null;
  /** While this is in the future, GitHub is not asked again. */
  backoff_until: string | null;
}

const RunRowSchema = z.object({ data: z.string() });

async function open(home: FactoryHome): Promise<DatabaseSync> {
  const file = activityCachePath(home);
  await mkdir(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS runs (repo TEXT NOT NULL, id INTEGER NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (repo, id));
    CREATE INDEX IF NOT EXISTS runs_repo_created ON runs (repo, created_at);
    CREATE TABLE IF NOT EXISTS sync (repo TEXT PRIMARY KEY, fetched_at TEXT, error_reason TEXT, error_message TEXT, backoff_until TEXT);
  `);
  return db;
}

async function withDb<T>(home: FactoryHome, work: (db: DatabaseSync) => T): Promise<T> {
  const db = await open(home);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

/** Add what GitHub reported. A run that was already stored is replaced, because its status and conclusion change as it finishes. */
export function storeRuns(home: FactoryHome, repo: string, runs: CiRun[]): Promise<void> {
  return withDb(home, (db) => {
    db.exec("BEGIN");
    try {
      const put = db.prepare("INSERT OR REPLACE INTO runs (repo, id, created_at, data) VALUES (?, ?, ?, ?)");
      for (const run of runs) put.run(repo, run.id, run.created_at, JSON.stringify(run));
      db.prepare("DELETE FROM runs WHERE repo = ? AND id NOT IN (SELECT id FROM runs WHERE repo = ? ORDER BY created_at DESC, id DESC LIMIT ?)").run(repo, repo, KEEP_RUNS);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });
}

export function readRuns(home: FactoryHome, repo: string, limit = KEEP_RUNS): Promise<CiRun[]> {
  return withDb(home, (db) => {
    const rows = db.prepare("SELECT data FROM runs WHERE repo = ? ORDER BY created_at DESC, id DESC LIMIT ?").all(repo, limit);
    const out: CiRun[] = [];
    for (const row of rows) {
      const parsed = RunRowSchema.safeParse(row);
      if (!parsed.success) continue;
      try {
        out.push(JSON.parse(parsed.data.data) as CiRun);
      } catch {
        // a damaged row is skipped, and the next fetch replaces it
      }
    }
    return out;
  });
}

export function readSync(home: FactoryHome, repo: string): Promise<SyncRow | null> {
  return withDb(home, (db) => {
    const row = db.prepare("SELECT repo, fetched_at, error_reason, error_message, backoff_until FROM sync WHERE repo = ?").get(repo);
    return (row as SyncRow | undefined) ?? null;
  });
}

export function writeSync(home: FactoryHome, row: SyncRow): Promise<void> {
  return withDb(home, (db) => {
    db.prepare("INSERT OR REPLACE INTO sync (repo, fetched_at, error_reason, error_message, backoff_until) VALUES (?, ?, ?, ?, ?)").run(
      row.repo,
      row.fetched_at,
      row.error_reason,
      row.error_message,
      row.backoff_until,
    );
  });
}
