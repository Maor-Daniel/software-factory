import { DatabaseSync } from "node:sqlite";
import { appendFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FactoryHome,
  ReferenceSchema,
  ProjectSchema,
  addReference,
  appendJsonl,
  findOnPath,
  indexPath,
  isSafeRelativePath,
  listReferences,
  readEvents,
  recordEvent,
  reindex,
  runDoctor,
  saveProject,
  scanText,
  setLocalPath,
  listUnmappedProjects,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

async function newHome(): Promise<FactoryHome> {
  return FactoryHome.init(path.join(await tempDir(), "home"));
}

describe("schemas", () => {
  it("isSafeRelativePath rejects traversal, absolute and odd paths", () => {
    expect(isSafeRelativePath("a/b.png")).toBe(true);
    for (const bad of ["", "/etc/passwd", "../x", "a/../../x", "a//b", "a\\b", "./a"]) {
      expect(isSafeRelativePath(bad), bad).toBe(false);
    }
  });

  it("project names cannot contain separators or start with a dot", () => {
    expect(ProjectSchema.safeParse({ name: "acme-web", remote: "r" }).success).toBe(true);
    for (const name of ["../x", "a/b", ".hidden", "", "a b"]) {
      expect(ProjectSchema.safeParse({ name, remote: "r" }).success, name).toBe(false);
    }
  });

  it("references need a url or file, accept only http(s), and keep files inside references/files", () => {
    const base = { id: "ref-0001", kind: "site", title: "t", captured_at: "2026-01-01T00:00:00Z" };
    expect(ReferenceSchema.safeParse(base).success).toBe(false);
    expect(ReferenceSchema.safeParse({ ...base, url: "https://example.com" }).success).toBe(true);
    expect(ReferenceSchema.safeParse({ ...base, url: "file:///etc/passwd" }).success).toBe(false);
    expect(ReferenceSchema.safeParse({ ...base, url: "javascript:alert(1)" }).success).toBe(false);
    expect(ReferenceSchema.safeParse({ ...base, file: "../../etc/passwd" }).success).toBe(false);
    expect(ReferenceSchema.safeParse({ ...base, file: "decks/q3.pdf" }).success).toBe(true);
  });
});

describe("ledger and jsonl", () => {
  it("records structured events and refuses verbatim text", async () => {
    const home = await newHome();
    await recordEvent(home, { type: "pr.ready", project: "acme-web", data: { pr: 42 } });
    await expect(recordEvent(home, { type: "task.status", data: { text: "token=abc" } })).rejects.toThrow(/verbatim/);
    const events = await readEvents(home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "pr.ready", project: "acme-web", data: { pr: 42 } });
  });

  it("skips a torn or invalid line instead of failing the whole read", async () => {
    const home = await newHome();
    await addReference(home, {
      id: "ref-0001",
      kind: "site",
      title: "ok",
      url: "https://example.com",
      captured_at: "2026-01-01T00:00:00Z",
    });
    await appendFile(home.resolve("references", "index.jsonl"), '{"id":"ref-0002","kind":"si'); // torn write
    await appendJsonl(home.resolve("references", "index.jsonl"), { not: "a reference" });
    expect((await listReferences(home)).map((r) => r.id)).toEqual(["ref-0001"]);
  });
});

describe("reindex", () => {
  it("rebuilds the SQLite index from the files and can be re-run", async () => {
    const home = await newHome();
    await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
    await saveProject(home, { name: "acme-api", remote: "git@github.com:acme/api.git", delivery_mode: "direct-pr" });
    await addReference(home, {
      id: "ref-0001",
      kind: "deck",
      title: "Q3 deck",
      file: "decks/q3.pdf",
      tags: ["investor"],
      captured_at: "2026-01-01T00:00:00Z",
    });
    await recordEvent(home, { type: "pr.ready", project: "acme-web" });

    expect(await reindex(home)).toEqual({ projects: 2, references: 1, events: 1 });
    expect(await reindex(home)).toEqual({ projects: 2, references: 1, events: 1 });

    const db = new DatabaseSync(indexPath(home), { readOnly: true });
    try {
      const rows = db.prepare("SELECT name, delivery_mode FROM projects ORDER BY name").all();
      expect(rows.map((r) => ({ ...r }))).toEqual([
        { name: "acme-api", delivery_mode: "direct-pr" },
        { name: "acme-web", delivery_mode: "no-mistakes" },
      ]);
      expect(db.prepare("SELECT tags FROM refs").get()).toEqual({ tags: '["investor"]' });
    } finally {
      db.close();
    }
  });
});

describe("local paths", () => {
  it("tracks which projects still need a checkout on this machine", async () => {
    const home = await newHome();
    await saveProject(home, { name: "a", remote: "r1" });
    await saveProject(home, { name: "b", remote: "r2" });
    expect(await listUnmappedProjects(home)).toEqual(["a", "b"]);
    await setLocalPath(home, "a", "/code/a");
    expect(await listUnmappedProjects(home)).toEqual(["b"]);
    await expect(setLocalPath(home, "b", "relative/path")).rejects.toThrow(/absolute/);
    await expect(setLocalPath(home, "../b", "/code/b")).rejects.toThrow(/Invalid project name/);
  });
});

describe("secrets and doctor", () => {
  it("scanText reports rule and line numbers only", () => {
    // The key header is split so this source file does not itself look like it contains a private key.
    const keyHeader = `${"-----BEGIN OPENSSH"} ${"PRIVATE KEY-----"}`;
    const text = ["fine", "export GH_TOKEN=abcdefgh12345678", keyHeader].join("\n");
    expect(scanText(text)).toEqual([
      { rule: "env-secret-assignment", line: 2 },
      { rule: "private-key", line: 3 },
    ]);
    expect(scanText("GH_TOKEN=$GH_TOKEN")).toEqual([]);
    expect(scanText("password = short")).toEqual([]);
  });

  it("findOnPath finds executables and ignores missing ones", async () => {
    const dir = await tempDir();
    const exe = path.join(dir, "fake-tool");
    await writeFile(exe, "#!/bin/sh\n", { mode: 0o755 });
    expect(await findOnPath("fake-tool", dir)).toBe(exe);
    expect(await findOnPath("not-there", dir)).toBeNull();
  });

  it("doctor reports the expected checks without leaking auth output", async () => {
    const home = await newHome();
    const results = await runDoctor(home);
    const ids = results.map((r) => r.id);
    expect(ids).toEqual(expect.arrayContaining(["node", "git", "no-mistakes", "agent-claude", "chrome", "firstmate"]));
    expect(results.find((r) => r.id === "node")?.status).toBe("pass");
    expect(results.find((r) => r.id === "firstmate")?.status).toBe("warn");
    for (const r of results) expect(["pass", "warn", "fail"]).toContain(r.status);
  });
});
