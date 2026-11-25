import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { type CiRun, FactoryHome, KEEP_RUNS, activityCachePath, indexPath, readRuns, readSync, reindex, storeRuns, writeSync } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const run = (id: number, createdAt: string, over: Partial<CiRun> = {}): CiRun => ({
  id,
  workflow: "CI",
  title: `run ${id}`,
  status: "completed",
  conclusion: "success",
  branch: "main",
  event: "push",
  created_at: createdAt,
  updated_at: createdAt,
  url: `https://github.com/acme/web/actions/runs/${id}`,
  ...over,
});

async function home() {
  return FactoryHome.init(path.join(await tempDir(), "home"));
}

describe("the run cache", () => {
  it("keeps runs newest first, and stays on disk between calls", async () => {
    const h = await home();
    await storeRuns(h, "acme/web", [run(1, "2026-11-25T10:00:00Z"), run(3, "2026-11-25T12:00:00Z"), run(2, "2026-11-25T11:00:00Z")]);
    expect((await readRuns(h, "acme/web")).map((r) => r.id)).toEqual([3, 2, 1]);
    expect((await readRuns(h, "acme/web", 2)).map((r) => r.id)).toEqual([3, 2]);
    expect(await readRuns(h, "acme/other")).toEqual([]);
  });

  it("replaces a run that finished since it was stored, instead of duplicating it", async () => {
    const h = await home();
    await storeRuns(h, "acme/web", [run(7, "2026-11-25T10:00:00Z", { status: "in_progress", conclusion: null })]);
    await storeRuns(h, "acme/web", [run(7, "2026-11-25T10:00:00Z", { status: "completed", conclusion: "failure" })]);
    const runs = await readRuns(h, "acme/web");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "completed", conclusion: "failure" });
  });

  it("keeps the newest few hundred runs of a repository, and never touches another's", async () => {
    const h = await home();
    const many = Array.from({ length: KEEP_RUNS + 25 }, (_, i) => run(i + 1, new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString()));
    await storeRuns(h, "acme/web", many);
    await storeRuns(h, "acme/other", [run(9000, "2025-01-01T00:00:00Z")]);
    const db = new DatabaseSync(activityCachePath(h));
    const stored = (db.prepare("SELECT COUNT(*) AS n FROM runs WHERE repo = ?").get("acme/web") as { n: number }).n;
    db.close();
    expect(stored).toBe(KEEP_RUNS); // what is on disk, not only what a read returns
    const kept = await readRuns(h, "acme/web", KEEP_RUNS + 100);
    expect(kept).toHaveLength(KEEP_RUNS);
    expect(kept[0]?.id).toBe(KEEP_RUNS + 25);
    expect(kept.at(-1)?.id).toBe(26);
    expect(await readRuns(h, "acme/other")).toHaveLength(1);
  });

  it("skips a damaged row instead of failing the whole read", async () => {
    const h = await home();
    await storeRuns(h, "acme/web", [run(1, "2026-11-25T10:00:00Z")]);
    const db = new DatabaseSync(activityCachePath(h));
    db.prepare("INSERT INTO runs (repo, id, created_at, data) VALUES (?, ?, ?, ?)").run("acme/web", 2, "2026-11-25T11:00:00Z", "{not json");
    db.close();
    expect((await readRuns(h, "acme/web")).map((r) => r.id)).toEqual([1]);
  });

  it("remembers when GitHub was last read and why it could not be", async () => {
    const h = await home();
    expect(await readSync(h, "acme/web")).toBeNull();
    await writeSync(h, { repo: "acme/web", fetched_at: "2026-11-25T12:00:00.000Z", error_reason: "rate-limited", error_message: "wait", backoff_until: "2026-11-25T13:00:00.000Z" });
    expect(await readSync(h, "acme/web")).toEqual({ repo: "acme/web", fetched_at: "2026-11-25T12:00:00.000Z", error_reason: "rate-limited", error_message: "wait", backoff_until: "2026-11-25T13:00:00.000Z" });
    await writeSync(h, { repo: "acme/web", fetched_at: "2026-11-25T14:00:00.000Z", error_reason: null, error_message: null, backoff_until: null });
    expect((await readSync(h, "acme/web"))?.error_reason).toBeNull();
  });

  it("lives in .cache in a file of its own, so rebuilding the index does not lose it", async () => {
    const h = await home();
    await storeRuns(h, "acme/web", [run(1, "2026-11-25T10:00:00Z")]);
    expect(activityCachePath(h)).toBe(path.join(h.root, ".cache", "activity.sqlite"));
    expect(activityCachePath(h)).not.toBe(indexPath(h));
    await reindex(h);
    await reindex(h);
    expect((await stat(activityCachePath(h))).isFile()).toBe(true);
    expect(await readRuns(h, "acme/web")).toHaveLength(1);
  });

  it("is rebuilt from nothing when the file is deleted, which only costs a fetch", async () => {
    const h = await home();
    await storeRuns(h, "acme/web", [run(1, "2026-11-25T10:00:00Z")]);
    await mkdir(path.join(h.root, ".cache"), { recursive: true });
    await writeFile(activityCachePath(h), "");
    expect(await readRuns(h, "acme/web")).toEqual([]);
  });
});
