import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as tar from "tar";
import { describe, expect, it } from "vitest";
import {
  BundleManifestSchema,
  ExportBlockedError,
  FactoryHome,
  addReference,
  exportHome,
  importBundle,
  listProjects,
  listReferences,
  readEvents,
  recordEvent,
  saveProject,
  setLocalPath,
  walkFiles,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

async function populatedHome(base: string): Promise<FactoryHome> {
  const home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await setLocalPath(home, "acme-web", "/Users/someone/code/acme-web");
  await addReference(home, {
    id: "ref-0001",
    kind: "site",
    title: "Pricing page we liked",
    url: "https://example.com/pricing",
    tags: ["landing"],
    note: "Clear tiers",
    captured_at: "2026-11-25T10:00:00.000Z",
  });
  await recordEvent(home, { type: "mission.dispatched", project: "acme-web", item: "i-1", data: { task: "t-9" } });
  await mkdir(home.resolve("skills", "global", "frontend-design"), { recursive: true });
  await writeFile(home.resolve("skills", "global", "frontend-design", "SKILL.md"), "---\nname: frontend-design\n---\n");
  // Machine-local state that must never travel.
  await writeFile(home.resolve(".secret", "token"), "super-secret-local-token-value");
  await writeFile(home.resolve(".cache", "index.sqlite"), "cache");
  await mkdir(home.resolve(".tools", "firstmate"), { recursive: true });
  await writeFile(home.resolve(".tools", "firstmate", "AGENTS.md"), "tool");
  return home;
}

describe("export / import", () => {
  it("round-trips every portable file byte for byte and leaves machine-local state behind", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    const bundle = path.join(base, "out", "factory.tar.gz");

    const exported = await exportHome(home, { out: bundle });
    const paths = exported.manifest.files.map((f) => f.path);
    expect(paths).toContain("factory.json");
    expect(paths).toContain("projects/acme-web/project.yaml");
    expect(paths).toContain("skills/global/frontend-design/SKILL.md");
    expect(paths).toContain("ledger/events.jsonl");
    expect(paths.some((p) => p.startsWith(".secret") || p.startsWith(".cache") || p.startsWith(".tools") || p.startsWith(".local"))).toBe(false);
    BundleManifestSchema.parse(exported.manifest);

    const target = path.join(base, "new-machine", "home");
    const imported = await importBundle(bundle, { target });

    // Same portable tree: identical paths and contents.
    const original = await walkFiles(home.root, { skipExcluded: true });
    const restored = await walkFiles(target, { skipExcluded: true });
    expect(restored).toEqual(original);
    for (const rel of original) {
      expect(await readFile(path.join(target, rel))).toEqual(await readFile(home.resolve(rel)));
    }

    // Same identity and data.
    expect(imported.home.manifest.id).toBe(home.manifest.id);
    expect((await listProjects(imported.home)).map((p) => p.name)).toEqual(["acme-web"]);
    expect((await listReferences(imported.home)).map((r) => r.id)).toEqual(["ref-0001"]);
    expect((await readEvents(imported.home)).map((e) => e.type)).toEqual(["mission.dispatched"]);

    // Machine-local state stayed behind; the token was not carried over.
    await expect(stat(path.join(target, ".secret", "token"))).rejects.toThrow();
    await expect(stat(path.join(target, ".tools"))).rejects.toThrow();
    // Local checkout paths are machine-specific, so the project must be reported as unmapped.
    expect(imported.unmapped).toEqual(["acme-web"]);
    // Machine-local directories are recreated empty.
    expect((await stat(path.join(target, ".local"))).isDirectory()).toBe(true);
  });

  it("refuses to import into a non-empty target", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    const bundle = path.join(base, "factory.tar.gz");
    await exportHome(home, { out: bundle });

    const target = path.join(base, "occupied");
    await mkdir(target);
    await writeFile(path.join(target, "keep.txt"), "mine");
    await expect(importBundle(bundle, { target })).rejects.toMatchObject({ code: "target-exists" });
    expect(await readFile(path.join(target, "keep.txt"), "utf8")).toBe("mine");
  });

  it("refuses to write the bundle inside the home", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    await expect(exportHome(home, { out: home.resolve("ledger", "x.tar.gz") })).rejects.toMatchObject({
      code: "path-escape",
    });
  });

  /** Unpack a bundle, apply `mutate`, and pack it again. */
  async function tampered(bundle: string, mutate: (unpacked: string) => Promise<void>): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "sf-tamper-"));
    await tar.x({ file: bundle, cwd: dir });
    await mutate(dir);
    const out = `${bundle}.tampered.tar.gz`;
    await tar.c({ gzip: true, file: out, cwd: dir, portable: true }, await readdir(dir));
    await rm(dir, { recursive: true, force: true });
    return out;
  }

  it("detects a file changed after export", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    const bundle = path.join(base, "factory.tar.gz");
    await exportHome(home, { out: bundle });

    const bad = await tampered(bundle, async (dir) => {
      await writeFile(path.join(dir, "home", "projects", "acme-web", "project.yaml"), "name: acme-web\nremote: evil\n");
    });
    const target = path.join(base, "t1");
    await expect(importBundle(bad, { target })).rejects.toMatchObject({ code: "checksum-mismatch" });
    // Nothing was laid down.
    await expect(stat(target)).rejects.toThrow();
  });

  it("detects a file that is not in the manifest", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    const bundle = path.join(base, "factory.tar.gz");
    await exportHome(home, { out: bundle });

    const bad = await tampered(bundle, async (dir) => {
      await writeFile(path.join(dir, "home", "smuggled.txt"), "x");
    });
    await expect(importBundle(bad, { target: path.join(base, "t2") })).rejects.toMatchObject({
      code: "unexpected-file",
    });
  });

  it("rejects a manifest that lists a machine-local path", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    const bundle = path.join(base, "factory.tar.gz");
    await exportHome(home, { out: bundle });

    const bad = await tampered(bundle, async (dir) => {
      const manifestPath = path.join(dir, "manifest.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifest.files.push({ path: ".secret/token", size: 1, sha256: "0".repeat(64) });
      await writeFile(manifestPath, JSON.stringify(manifest));
    });
    await expect(importBundle(bad, { target: path.join(base, "t3") })).rejects.toMatchObject({ code: "bad-bundle" });
  });

  it("rejects a bundle from a newer schema and one that is not a bundle at all", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    const bundle = path.join(base, "factory.tar.gz");
    await exportHome(home, { out: bundle });

    const newer = await tampered(bundle, async (dir) => {
      const manifestPath = path.join(dir, "manifest.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifest.schema_version = 99;
      await writeFile(manifestPath, JSON.stringify(manifest));
    });
    await expect(importBundle(newer, { target: path.join(base, "t4") })).rejects.toMatchObject({
      code: "schema-too-new",
    });

    const junk = path.join(base, "junk.tar.gz");
    await writeFile(junk, "not a tarball");
    await expect(importBundle(junk, { target: path.join(base, "t5") })).rejects.toMatchObject({ code: "bad-bundle" });
  });
});

describe("secret scan on export", () => {
  it("blocks the export, names the file and rule, and never echoes the secret", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`; // 40 chars after the prefix
    await addReference(home, {
      id: "ref-0002",
      kind: "site",
      title: "Oops",
      url: "https://example.com/x",
      note: `deploy with ${secret}`,
      captured_at: "2026-11-25T10:00:00.000Z",
    });
    const bundle = path.join(base, "factory.tar.gz");

    const err = await exportHome(home, { out: bundle }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExportBlockedError);
    const blocked = err as ExportBlockedError;
    expect(blocked.findings).toEqual([{ path: "references/index.jsonl", line: 2, rule: "github-token" }]);
    expect(blocked.message).not.toContain(secret);
    // No partial bundle was left behind.
    await expect(stat(bundle)).rejects.toThrow();
    await expect(stat(`${bundle}.${process.pid}.tmp`)).rejects.toThrow();
  });

  it("exports anyway only when explicitly allowed", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    // Built at runtime so this source file does not itself look like it contains a key.
    const fakeAwsKey = `${"AKIA"}${"ABCDEFGHIJKLMNOP"}`;
    await writeFile(home.resolve("config", "notes.txt"), `AWS key ${fakeAwsKey}\n`);
    const bundle = path.join(base, "factory.tar.gz");
    await expect(exportHome(home, { out: bundle })).rejects.toBeInstanceOf(ExportBlockedError);
    const result = await exportHome(home, { out: bundle, allowSecrets: true });
    expect(result.manifest.files.map((f) => f.path)).toContain("config/notes.txt");
  });

  it("does not scan the excluded local token file, because it never leaves the machine", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    await writeFile(home.resolve(".secret", "token"), `ghp_${"z9Y8x7W6v5".repeat(4)}`);
    const result = await exportHome(home, { out: path.join(base, "ok.tar.gz") });
    expect(result.files).toBeGreaterThan(0);
  });
});
