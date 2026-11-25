import { readFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  ExportBlockedError,
  FactoryHome,
  createFileReference,
  createUrlReference,
  exportHome,
  importBundle,
  indexPath,
  listReferences,
  referenceFilePath,
  reindex,
  setReferenceThumbnail,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels"), Buffer.from([0, 1, 2, 3])]);
const PDF = Buffer.from("%PDF-1.7\nbody text");

describe("references in an export", () => {
  it("carries the index, the uploaded files and the screenshots to another machine unchanged", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const page = await createUrlReference(home, { url: "https://example.com/pricing", title: "Pricing", tags: "landing", note: "Clear tiers" });
    await setReferenceThumbnail(home, page.id, PNG);
    const image = await createFileReference(home, { name: "Hero.png", data: PNG, tags: "design" });
    const deck = await createFileReference(home, { name: "talk.pdf", data: PDF, kind: "deck" });

    const exported = await exportHome(home, { out: path.join(base, "factory.tar.gz") });
    const paths = exported.manifest.files.map((f) => f.path);
    expect(paths).toEqual(expect.arrayContaining(["references/index.jsonl", `references/files/${page.id}/thumb.png`, `references/files/${image.id}/Hero.png`, `references/files/${deck.id}/talk.pdf`]));

    const target = path.join(base, "new-machine");
    await importBundle(path.join(base, "factory.tar.gz"), { target });
    const moved = await FactoryHome.open(target);
    expect(await listReferences(moved)).toEqual(await listReferences(home));
    for (const ref of await listReferences(moved)) {
      for (const rel of [ref.file, ref.thumb]) if (rel) expect((await readFile(referenceFilePath(moved, rel))).equals(await readFile(referenceFilePath(home, rel)))).toBe(true);
    }
    expect((await listReferences(moved)).find((r) => r.id === deck.id)).toMatchObject({ kind: "deck", mime: "application/pdf" });
  });

  it("is searchable in the index after it is rebuilt", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    await createUrlReference(home, { url: "https://example.com/", title: "Pricing", tags: "landing, pricing" });
    await createFileReference(home, { name: "a.png", data: PNG });
    expect((await reindex(home)).references).toBe(2);
    const db = new DatabaseSync(indexPath(home));
    const rows = db.prepare("SELECT title, tags FROM refs ORDER BY title").all() as { title: string; tags: string }[];
    db.close();
    expect(rows.map((r) => r.title)).toEqual(["Pricing", "a"]);
    expect(JSON.parse(rows[0]?.tags ?? "[]")).toEqual(["landing", "pricing"]);
  });

  it("refuses to export a note that has a secret in it, so a reference cannot carry one out", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    await createUrlReference(home, { url: "https://example.com/", note: `login with ${"ghp_"}${"A".repeat(36)}` });
    await expect(exportHome(home, { out: path.join(base, "factory.tar.gz") })).rejects.toBeInstanceOf(ExportBlockedError);
  });
});
