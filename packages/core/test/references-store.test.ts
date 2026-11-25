import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FactoryHome,
  addReference,
  cleanNote,
  cleanTags,
  cleanTitle,
  createFileReference,
  createItem,
  createUrlReference,
  deleteReference,
  getReference,
  guessKind,
  listReferences,
  referenceFilePath,
  referenceUsage,
  saveProject,
  setReferenceThumbnail,
  updateReference,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels")]);
const PDF = Buffer.from("%PDF-1.7\nbody");

async function home() {
  return FactoryHome.init(path.join(await tempDir(), "home"));
}
const filesIn = async (h: FactoryHome, id: string) => readdir(h.resolve("references", "files", id)).catch(() => null);

describe("cleaning what a person types", () => {
  it("makes a title one line, and refuses an empty one", () => {
    expect(cleanTitle("  Pricing   page\n## Injected heading\r\nmore\u2028and\u0000more  ")).toBe("Pricing page ## Injected heading more and more");
    expect(cleanTitle("x".repeat(500))).toHaveLength(200);
    expect(() => cleanTitle("   \n ")).toThrowError(expect.objectContaining({ code: "reference-invalid" }));
    expect(() => cleanTitle(undefined)).toThrow();
  });

  it("turns tags into lowercase words, drops empty and repeated ones, and caps them", () => {
    expect(cleanTags("Landing Page, pricing, , PRICING, 3D!, -x, a.b_c")).toEqual(["landing-page", "pricing", "3d", "x", "a.b_c"]);
    expect(cleanTags(["Dark Mode", 5, "  "])).toEqual(["dark-mode", "5"]);
    expect(cleanTags(undefined)).toEqual([]);
    expect(cleanTags("x".repeat(100))).toEqual(["x".repeat(40)]);
    expect(() => cleanTags(Array.from({ length: 21 }, (_, i) => `t${i}`))).toThrowError(expect.objectContaining({ message: "A reference can have at most 20 tags" }));
  });

  it("keeps a note's line breaks, and drops control characters and anything over 2000 characters", () => {
    expect(cleanNote("  Clear tiers\r\nNice hero\u0007\u0000  ")).toBe("Clear tiers\nNice hero");
    expect(() => cleanNote("x".repeat(2001))).toThrowError(expect.objectContaining({ code: "reference-invalid" }));
  });

  it("guesses what an address is, and leaves the person to change it", () => {
    const kind = (u: string) => guessKind(new URL(u));
    expect(kind("https://example.com/deck.PDF")).toBe("pdf");
    expect(kind("https://example.com/hero.jpeg")).toBe("image");
    expect(kind("https://example.com/demo.webm")).toBe("video");
    expect(kind("https://speakerdeck.com/someone/talk")).toBe("deck");
    expect(kind("https://docs.google.com/presentation/d/abc/edit")).toBe("deck");
    expect(kind("https://docs.google.com/document/d/abc")).toBe("site");
    expect(kind("https://stripe.com/pricing")).toBe("site");
  });
});

describe("creating references", () => {
  it("keeps a web address, normalised, with a title made from the host when none is given", async () => {
    const h = await home();
    const ref = await createUrlReference(h, { url: " https://www.Stripe.com/pricing ", tags: "Pricing, Landing", note: "  Clear tiers " });
    expect(ref).toMatchObject({ kind: "site", title: "stripe.com", url: "https://www.stripe.com/pricing", tags: ["pricing", "landing"], note: "Clear tiers" });
    expect(ref.id).toMatch(/^r-[0-9a-f]{8}$/);
    expect(new Date(ref.captured_at).toString()).not.toBe("Invalid Date");
    expect(await listReferences(h)).toEqual([ref]);
  });

  it("refuses an address it cannot keep, and a kind it does not know", async () => {
    const h = await home();
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "not a url", "https://user:pw@example.com/"]) {
      await expect(createUrlReference(h, { url }), url).rejects.toMatchObject({ code: "reference-invalid" });
    }
    await expect(createUrlReference(h, { url: "https://example.com/", kind: "weird" })).rejects.toMatchObject({ message: "Unknown kind: weird" });
    expect(await listReferences(h)).toEqual([]);
  });

  it("stores an upload under its own folder, with what was found about it, and a title from its name", async () => {
    const h = await home();
    const ref = await createFileReference(h, { name: "C:\\shots\\Hero Mockup.PNG", data: PNG, tags: "design" });
    expect(ref).toMatchObject({ kind: "image", title: "Hero Mockup", mime: "image/png", bytes: PNG.length, original_name: "Hero Mockup.PNG", tags: ["design"] });
    expect(ref.file).toBe(`${ref.id}/Hero-Mockup.png`);
    expect(await readFile(referenceFilePath(h, ref.file as string))).toEqual(PNG);
    expect(await filesIn(h, ref.id)).toEqual(["Hero-Mockup.png"]);
  });

  it("lets a PDF be a deck, and refuses a kind the content cannot be", async () => {
    const h = await home();
    expect((await createFileReference(h, { name: "talk.pdf", data: PDF, kind: "deck" })).kind).toBe("deck");
    await expect(createFileReference(h, { name: "a.png", data: PNG, kind: "pdf" })).rejects.toMatchObject({ message: "A image file can be kept as image, other, not as pdf" });
    await expect(createFileReference(h, { name: "a.png", data: PNG, kind: "site" })).rejects.toMatchObject({ code: "reference-invalid" });
  });

  it("refuses what is not a kept type, and leaves nothing behind", async () => {
    const h = await home();
    await expect(createFileReference(h, { name: "x.svg", data: Buffer.from("<svg/>") })).rejects.toMatchObject({ code: "reference-invalid" });
    expect(await listReferences(h)).toEqual([]);
    expect(await readdir(h.resolve("references", "files"))).toEqual([]);
  });

  it("removes the folder it made when the record could not be written", async () => {
    const h = await home();
    await mkdir(h.resolve("references", "index.jsonl"), { recursive: true }); // a folder where the index file should be
    await expect(createFileReference(h, { name: "a.png", data: PNG })).rejects.toThrow();
    expect(await readdir(h.resolve("references", "files"))).toEqual([]);
  });

  it("does not lose a record when many are added at once", async () => {
    const h = await home();
    const made = await Promise.all(Array.from({ length: 25 }, (_, i) => (i % 2 ? createUrlReference(h, { url: `https://example.com/${i}` }) : createFileReference(h, { name: `f${i}.png`, data: PNG }))));
    const listed = await listReferences(h);
    expect(listed).toHaveLength(25);
    expect(new Set(listed.map((r) => r.id)).size).toBe(25);
    expect(new Set(made.map((r) => r.id))).toEqual(new Set(listed.map((r) => r.id)));
  });

  it("still takes a complete record that was made some other way", async () => {
    const h = await home();
    await addReference(h, { id: "ref-0001", kind: "site", title: "Old one", url: "https://example.com/", tags: [], note: "", captured_at: "2026-11-25T10:00:00.000Z" });
    expect((await listReferences(h)).map((r) => r.id)).toEqual(["ref-0001"]);
    await expect(addReference(h, { id: "x", kind: "site", title: "t" })).rejects.toThrow();
  });
});

describe("changing and removing references", () => {
  it("changes the title, tags, note and kind, and checks them the same way", async () => {
    const h = await home();
    const ref = await createUrlReference(h, { url: "https://example.com/" });
    const next = await updateReference(h, ref.id, { title: "New\ntitle", tags: "A, b", note: "n", kind: "deck" });
    expect(next).toMatchObject({ title: "New title", tags: ["a", "b"], note: "n", kind: "deck", url: "https://example.com/" });
    expect(await getReference(h, ref.id)).toEqual(next);
    await expect(updateReference(h, ref.id, { title: " " })).rejects.toMatchObject({ code: "reference-invalid" });
    await expect(updateReference(h, ref.id, { kind: "nope" })).rejects.toMatchObject({ code: "reference-invalid" });
    await expect(updateReference(h, "r-00000000", { title: "x" })).rejects.toMatchObject({ code: "reference-not-found" });
  });

  it("keeps an uploaded file to the kinds its content allows, and gives it no address to change", async () => {
    const h = await home();
    const ref = await createFileReference(h, { name: "a.pdf", data: PDF });
    expect((await updateReference(h, ref.id, { kind: "deck" })).kind).toBe("deck");
    await expect(updateReference(h, ref.id, { kind: "image" })).rejects.toMatchObject({ code: "reference-invalid" });
    await expect(updateReference(h, ref.id, { url: "https://example.com/" })).rejects.toMatchObject({ message: "An uploaded file has no address to change" });
  });

  it("drops the screenshot when the address changes, and removes only a screenshot of its own", async () => {
    const h = await home();
    const ref = await createUrlReference(h, { url: "https://example.com/" });
    const withThumb = await setReferenceThumbnail(h, ref.id, PNG);
    expect(withThumb.thumb).toBe(`${ref.id}/thumb.png`);
    expect(await readFile(referenceFilePath(h, `${ref.id}/thumb.png`))).toEqual(PNG);

    expect((await updateReference(h, ref.id, { note: "same address" })).thumb).toBe(`${ref.id}/thumb.png`);
    const moved = await updateReference(h, ref.id, { url: "https://example.org/" });
    expect(moved.thumb).toBeUndefined();
    await expect(stat(referenceFilePath(h, `${ref.id}/thumb.png`))).rejects.toThrow();

    // A record that points at a screenshot somewhere else does not get that file deleted.
    await mkdir(h.resolve("references", "files", "legacy"), { recursive: true });
    await writeFile(h.resolve("references", "files", "legacy", "shot.png"), "not ours");
    await addReference(h, { id: "ref-9999", kind: "site", title: "Legacy", url: "https://example.com/", thumb: "legacy/shot.png", tags: [], note: "", captured_at: "2026-11-25T10:00:00.000Z" });
    await updateReference(h, "ref-9999", { url: "https://example.org/x" });
    expect(await readFile(h.resolve("references", "files", "legacy", "shot.png"), "utf8")).toBe("not ours");
  });

  it("deletes a reference and the folder the library made for it, and nothing else", async () => {
    const h = await home();
    const keep = await createFileReference(h, { name: "keep.png", data: PNG });
    const gone = await createFileReference(h, { name: "gone.png", data: PNG });
    await setReferenceThumbnail(h, gone.id, PNG);
    await writeFile(h.resolve("references", "files", "stray.txt"), "someone else's file");

    await deleteReference(h, gone.id);
    expect((await listReferences(h)).map((r) => r.id)).toEqual([keep.id]);
    expect(await filesIn(h, gone.id)).toBeNull();
    expect(await filesIn(h, keep.id)).toEqual(["keep.png"]);
    expect(await readFile(h.resolve("references", "files", "stray.txt"), "utf8")).toBe("someone else's file");
    await expect(deleteReference(h, gone.id)).rejects.toMatchObject({ code: "reference-not-found" });
  });

  it("leaves a file that a record points at somewhere else alone", async () => {
    const h = await home();
    await mkdir(h.resolve("references", "files", "legacy"), { recursive: true });
    await writeFile(h.resolve("references", "files", "legacy", "hero.png"), "not ours");
    await addReference(h, { id: "ref-7777", kind: "image", title: "Legacy", file: "legacy/hero.png", tags: [], note: "", captured_at: "2026-11-25T10:00:00.000Z" });
    await deleteReference(h, "ref-7777");
    expect(await readFile(h.resolve("references", "files", "legacy", "hero.png"), "utf8")).toBe("not ours");
  });

  it("refuses an id or a path that could point outside the library", async () => {
    const h = await home();
    for (const id of ["../x", "a/b", "", "x", "r-0000/../../..", "a b"]) {
      await expect(getReference(h, id), id).rejects.toMatchObject({ code: "reference-invalid" });
      await expect(deleteReference(h, id), id).rejects.toMatchObject({ code: "reference-invalid" });
    }
    for (const rel of ["../x", "/etc/passwd", "a/../../b", "a\\b", ""]) {
      expect(() => referenceFilePath(h, rel), rel).toThrowError(expect.objectContaining({ code: "reference-invalid" }));
    }
  });
});

describe("referenceUsage", () => {
  it("says which items name a reference, so deleting it can say what it leaves behind", async () => {
    const h = await home();
    await saveProject(h, { name: "acme-web", remote: "git@github.com:acme/web.git" });
    const ref = await createUrlReference(h, { url: "https://example.com/" });
    const other = await createUrlReference(h, { url: "https://example.org/" });
    const a = await createItem(h, { project: "acme-web", title: "Add login", idea: "Sign in.", references: [ref.id] });
    const b = await createItem(h, { project: "acme-web", title: "Add pricing", idea: "Tiers.", references: [ref.id, other.id] });
    const usage = await referenceUsage(h);
    expect(usage[ref.id]?.map((u) => u.item).sort()).toEqual([a.id, b.id].sort());
    expect(usage[other.id]).toEqual([{ item: b.id, project: "acme-web", title: "Add pricing" }]);
    expect(await referenceUsage(await home())).toEqual({});
  });
});
