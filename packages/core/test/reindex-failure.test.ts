import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cleanupTempDirs, tempDir } from "./helpers";

// A real node:sqlite database whose first CREATE TABLE can be made to fail. Everything else, including
// ROLLBACK, goes to the real engine, so "cannot rollback - no transaction is active" is the real message.
// This lives in its own file because vi.mock replaces the module for the whole file.
const failure = vi.hoisted(() => ({ on: false }));

vi.mock("node:sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:sqlite")>();
  class FlakyDatabase extends actual.DatabaseSync {
    exec(sql: string): void {
      if (failure.on && sql.includes("CREATE TABLE projects")) throw new Error("disk I/O error");
      super.exec(sql);
    }
  }
  return { ...actual, DatabaseSync: FlakyDatabase };
});

import { FactoryHome, reindex } from "../src";

cleanupTempDirs();

describe("reindex failure", () => {
  it("reports the original error when the schema cannot be created, not a rollback error", async () => {
    const home = await FactoryHome.init(path.join(await tempDir(), "home"));

    failure.on = true;
    try {
      // Fails before BEGIN, so there is no transaction to roll back. A blind ROLLBACK here would replace
      // this message with "cannot rollback - no transaction is active".
      await expect(reindex(home)).rejects.toThrow("disk I/O error");
    } finally {
      failure.on = false;
    }

    // The failed attempt left nothing that blocks the next one.
    expect(await reindex(home)).toEqual({ projects: 0, references: 0, events: 0 });
  });
});
