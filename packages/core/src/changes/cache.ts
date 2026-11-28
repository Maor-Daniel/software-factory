import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { SyncRow } from "../activity/cache";
import type { FactoryHome } from "../home";
import type { PullFiles, PullRequest } from "./github";

/**
 * The pull requests GitHub last reported, and the files of those that were opened.
 * It has a file of its own in .cache, which is never exported, because a diff can hold anything somebody committed.
 * Losing it only costs one fetch.
 */
export function changesCachePath(home: FactoryHome): string {
  return home.resolve(".cache", "changes.sqlite");
}

/** Newer pull requests than this are kept for a repository. */
export const KEEP_PULLS = 200;

const DataRow = z.object({ data: z.string() });

async function open(home: FactoryHome): Promise<DatabaseSync> {
  const file = changesCachePath(home);
  await mkdir(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS pulls (repo TEXT NOT NULL, number INTEGER NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (repo, number));
    CREATE INDEX IF NOT EXISTS pulls_repo_created ON pulls (repo, created_at);
    CREATE TABLE IF NOT EXISTS pull_files (repo TEXT NOT NULL, number INTEGER NOT NULL, pull_updated_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (repo, number));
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

function parseRow<T>(row: unknown): T | null {
  const parsed = DataRow.safeParse(row);
  if (!parsed.success) return null;
  try {
    return JSON.parse(parsed.data.data) as T;
  } catch {
    return null; // a damaged row is skipped, and the next fetch replaces it
  }
}

/** Add what GitHub reported. A pull request that was already stored is replaced, because it is edited and merged later. */
export function storePulls(home: FactoryHome, repo: string, pulls: PullRequest[]): Promise<void> {
  return withDb(home, (db) => {
    db.exec("BEGIN");
    try {
      const put = db.prepare("INSERT OR REPLACE INTO pulls (repo, number, created_at, data) VALUES (?, ?, ?, ?)");
      for (const p of pulls) put.run(repo, p.number, p.created_at, JSON.stringify(p));
      const keep = "SELECT number FROM pulls WHERE repo = ? ORDER BY created_at DESC, number DESC LIMIT ?";
      db.prepare(`DELETE FROM pulls WHERE repo = ? AND number NOT IN (${keep})`).run(repo, repo, KEEP_PULLS);
      db.prepare("DELETE FROM pull_files WHERE repo = ? AND number NOT IN (SELECT number FROM pulls WHERE repo = ?)").run(repo, repo);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });
}

export function readPulls(home: FactoryHome, repo: string, limit = KEEP_PULLS): Promise<PullRequest[]> {
  return withDb(home, (db) => {
    const rows = db.prepare("SELECT data FROM pulls WHERE repo = ? ORDER BY created_at DESC, number DESC LIMIT ?").all(repo, limit);
    return rows.map((r) => parseRow<PullRequest>(r)).filter((p): p is PullRequest => p !== null);
  });
}

export function readPull(home: FactoryHome, repo: string, number: number): Promise<PullRequest | null> {
  return withDb(home, (db) => parseRow<PullRequest>(db.prepare("SELECT data FROM pulls WHERE repo = ? AND number = ?").get(repo, number)));
}

/** `pull_updated_at` is when the pull request was last changed when its files were read, so an open one can be read again once it moves. */
export function storeFiles(home: FactoryHome, repo: string, number: number, pullUpdatedAt: string, files: PullFiles): Promise<void> {
  return withDb(home, (db) => {
    db.prepare("INSERT OR REPLACE INTO pull_files (repo, number, pull_updated_at, data) VALUES (?, ?, ?, ?)").run(repo, number, pullUpdatedAt, JSON.stringify(files));
  });
}

export function readFiles(home: FactoryHome, repo: string, number: number): Promise<{ pull_updated_at: string; files: PullFiles } | null> {
  return withDb(home, (db) => {
    const row = db.prepare("SELECT pull_updated_at, data FROM pull_files WHERE repo = ? AND number = ?").get(repo, number) as { pull_updated_at: string; data: string } | undefined;
    const files = row ? parseRow<PullFiles>(row) : null;
    return row && files ? { pull_updated_at: row.pull_updated_at, files } : null;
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
