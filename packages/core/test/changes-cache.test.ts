import { stat } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FactoryHome, type PullRequest } from "../src";
import { KEEP_PULLS, changesCachePath, readFiles, readPull, readPulls, readSync, storeFiles, storePulls, writeSync } from "../src/changes/cache";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const pull = (number: number, createdAt: string, over: Partial<PullRequest> = {}): PullRequest => ({
  number,
  title: `PR ${number}`,
  body: "",
  state: "open",
  draft: false,
  author: "a",
  branch: "b",
  base: "main",
  created_at: createdAt,
  updated_at: createdAt,
  merged_at: null,
  closed_at: null,
  additions: 1,
  deletions: 0,
  changed_files: 1,
  url: `https://github.com/acme/web/pull/${number}`,
  ...over,
});

async function home() {
  return FactoryHome.init(path.join(await tempDir(), "home"));
}

describe("changes cache", () => {
  it("lives in its own file under .cache, which an export leaves out", async () => {
    const h = await home();
    await storePulls(h, "acme/web", [pull(1, "2026-01-01T00:00:00Z")]);
    expect(changesCachePath(h)).toBe(h.resolve(".cache", "changes.sqlite"));
    expect((await stat(changesCachePath(h))).isFile()).toBe(true);
  });

  it("reads pull requests newest first and replaces one that was stored", async () => {
    const h = await home();
    await storePulls(h, "acme/web", [pull(1, "2026-01-01T00:00:00Z"), pull(2, "2026-01-02T00:00:00Z")]);
    await storePulls(h, "acme/web", [pull(1, "2026-01-01T00:00:00Z", { state: "merged", merged_at: "2026-01-03T00:00:00Z" })]);
    const got = await readPulls(h, "acme/web");
    expect(got.map((p) => [p.number, p.state])).toEqual([
      [2, "open"],
      [1, "merged"],
    ]);
    expect(await readPull(h, "acme/web", 1)).toMatchObject({ state: "merged" });
    expect(await readPull(h, "acme/web", 99)).toBeNull();
    expect(await readPulls(h, "acme/other")).toEqual([]);
  });

  it("keeps the newest few, and drops the files of one it dropped", async () => {
    const h = await home();
    const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString();
    await storePulls(h, "acme/web", [pull(1, day(0))]);
    await storeFiles(h, "acme/web", 1, day(0), { files: [], truncated: false });
    await storePulls(h, "acme/web", Array.from({ length: KEEP_PULLS }, (_, i) => pull(i + 2, day(i + 1))));
    expect(await readPulls(h, "acme/web", 1000)).toHaveLength(KEEP_PULLS);
    expect(await readPull(h, "acme/web", 1)).toBeNull();
    expect(await readFiles(h, "acme/web", 1)).toBeNull();
  });

  it("keeps the files of a pull request with the time it was read at", async () => {
    const h = await home();
    const files = { files: [{ filename: "a.ts", previous_filename: null, status: "modified", additions: 1, deletions: 0, patch: "@@", patch_cut: false }], truncated: false };
    expect(await readFiles(h, "acme/web", 5)).toBeNull();
    await storeFiles(h, "acme/web", 5, "2026-01-01T00:00:00Z", files);
    expect(await readFiles(h, "acme/web", 5)).toEqual({ pull_updated_at: "2026-01-01T00:00:00Z", files });
  });

  it("keeps when GitHub was last read", async () => {
    const h = await home();
    expect(await readSync(h, "acme/web")).toBeNull();
    const row = { repo: "acme/web", fetched_at: "2026-01-01T00:00:00Z", error_reason: null, error_message: null, backoff_until: null };
    await writeSync(h, row);
    expect(await readSync(h, "acme/web")).toEqual(row);
  });
});
