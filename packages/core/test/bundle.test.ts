import { createHash } from "node:crypto";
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
  previewExport,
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

    // Machine-local state stayed behind, and the token was not carried over.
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

  /**
   * Replace (or, with null, remove) the home's own factory.json inside an unpacked bundle and fix up
   * manifest.json to match, so the bundle still verifies and only the home's factory.json is wrong.
   */
  async function withHomeManifest(unpacked: string, text: string | null): Promise<void> {
    const manifestPath = path.join(unpacked, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const file = path.join(unpacked, "home", "factory.json");
    manifest.files = manifest.files.filter((f: { path: string }) => f.path !== "factory.json");
    if (text === null) {
      await rm(file);
    } else {
      await writeFile(file, text);
      manifest.files.push({
        path: "factory.json",
        size: Buffer.byteLength(text),
        sha256: createHash("sha256").update(text).digest("hex"),
      });
    }
    await writeFile(manifestPath, JSON.stringify(manifest));
  }

  it("lays nothing down when the bundled home has no usable factory.json, so a good bundle can still be imported", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    const bundle = path.join(base, "factory.tar.gz");
    await exportHome(home, { out: bundle });
    const target = path.join(base, "t6");

    const cases: { label: string; code: string; text: (original: string) => string | null }[] = [
      { label: "missing", code: "bad-bundle", text: () => null },
      { label: "invalid", code: "bad-bundle", text: () => '{"nope":true}' },
      { label: "newer schema", code: "schema-too-new", text: (o) => JSON.stringify({ ...JSON.parse(o), schema_version: 99 }) },
    ];
    for (const c of cases) {
      const bad = await tampered(bundle, async (dir) => {
        const original = await readFile(path.join(dir, "home", "factory.json"), "utf8");
        await withHomeManifest(dir, c.text(original));
      });
      await expect(importBundle(bad, { target }), c.label).rejects.toMatchObject({ code: c.code });
      // The bundle verified against its manifest, but the target must still not exist.
      await expect(stat(target), `${c.label}: target must not have been created`).rejects.toThrow();
    }

    // The failed attempts left nothing behind, so importing a good bundle into the same target works.
    const ok = await importBundle(bundle, { target });
    expect(ok.home.manifest.id).toBe(home.manifest.id);
  });

  it("rejects an unlisted file even when its name looks like an atomicWrite temp file", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    const bundle = path.join(base, "factory.tar.gz");
    await exportHome(home, { out: bundle });

    const smuggled = [
      "x.1.deadbeef.tmp",
      path.join("skills", "global", "frontend-design", "run.1.deadbeef.tmp"),
      path.join(".secret", "y.22.0badcafe.tmp"),
    ];
    for (const [i, rel] of smuggled.entries()) {
      const bad = await tampered(bundle, async (dir) => {
        const file = path.join(dir, "home", rel);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, "not in the manifest");
      });
      const target = path.join(base, `t7-${i}`);
      await expect(importBundle(bad, { target }), rel).rejects.toMatchObject({ code: "unexpected-file" });
      await expect(stat(target), `${rel}: target must not exist`).rejects.toThrow();
    }
  });

  it("exports a user file that merely ends in .tmp and skips only atomicWrite temp files", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    await writeFile(home.resolve("config", "notes.tmp"), "keep me");
    await writeFile(home.resolve("config", "settings.yaml.4242.deadbeef.tmp"), "half written");
    const bundle = path.join(base, "factory.tar.gz");

    const { manifest } = await exportHome(home, { out: bundle });
    const paths = manifest.files.map((f) => f.path);
    expect(paths).toContain("config/notes.tmp");
    expect(paths).not.toContain("config/settings.yaml.4242.deadbeef.tmp");

    const target = path.join(base, "t8");
    await importBundle(bundle, { target });
    expect(await readFile(path.join(target, "config", "notes.tmp"), "utf8")).toBe("keep me");
    await expect(stat(path.join(target, "config", "settings.yaml.4242.deadbeef.tmp"))).rejects.toThrow();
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

describe("previewExport", () => {
  it("says what the bundle would hold, grouped by where it sits, and what stays behind", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    // A capital letter sorts before lower case in a plain sort and after it by name, which is how the parts are listed.
    await mkdir(home.resolve("Zeta"), { recursive: true });
    await writeFile(home.resolve("Zeta", "notes.txt"), "z");
    const preview = await previewExport(home);
    const exported = await exportHome(home, { out: path.join(base, "factory.tar.gz") });

    // The preview and the real export agree on every file and every byte.
    expect(preview.files).toBe(exported.files);
    expect(preview.bytes).toBe(exported.bytes);
    expect(preview.parts.reduce((n, p) => n + p.files, 0)).toBe(preview.files);
    expect(preview.parts.reduce((n, p) => n + p.bytes, 0)).toBe(preview.bytes);

    const names = preview.parts.map((p) => p.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(names).toEqual(expect.arrayContaining(["factory.json", "config", "projects", "references", "skills", "ledger"]));
    expect(names.some((n) => n.startsWith("."))).toBe(false);
    expect(preview.parts.find((p) => p.name === "skills")).toMatchObject({ files: 1 });
    expect(preview.left_out).toEqual([".cache", ".secret", ".tools", ".local"]);
    expect(preview.findings).toEqual([]);
  });

  it("reports what the secret scan would block, with the file, line and rule and never the text, and writes nothing", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    await writeFile(home.resolve("config", "notes.txt"), `fine\ndeploy with ${secret}\n`);

    const preview = await previewExport(home);
    expect(preview.findings).toEqual([{ path: "config/notes.txt", line: 2, rule: "github-token" }]);
    expect(JSON.stringify(preview)).not.toContain(secret);
    // The preview and a real export refuse together.
    await expect(exportHome(home, { out: path.join(base, "factory.tar.gz") })).rejects.toBeInstanceOf(ExportBlockedError);
  });

  it("does not list a folder that is not there, and carries the pinned tool versions", async () => {
    const base = await tempDir();
    const home = await populatedHome(base);
    await rm(home.resolve(".tools"), { recursive: true });
    await home.setTools({ gh: "2.103.3" });
    const preview = await previewExport(home);
    expect(preview.left_out).toEqual([".cache", ".secret", ".local"]);
    expect(preview.tools).toEqual({ gh: "2.103.3" });
  });
});
