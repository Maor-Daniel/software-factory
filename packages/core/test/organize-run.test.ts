import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FactoryError, OrganizePlanner, Organizer, applyOrganize, undoOrganize } from "../src";

const sh = promisify(execFile);

let base: string; // the folder to organize
let outer: string;
let org: Organizer;

beforeEach(async () => {
  outer = await realpath(await mkdtemp(path.join(tmpdir(), "sf-organize-")));
  base = path.join(outer, "messy");
  await mkdir(base);
  org = new Organizer({ homeDir: path.join(outer, "fake-home") });
});
afterEach(async () => {
  await chmod(path.join(base, "locked"), 0o755).catch(() => undefined);
  await rm(outer, { recursive: true, force: true });
});

const put = async (rel: string, text = "x") => {
  await mkdir(path.dirname(path.join(base, rel)), { recursive: true });
  await writeFile(path.join(base, rel), text);
};
const has = (rel: string) => lstat(path.join(base, rel)).then(() => true, () => false);
const tree = async (dir = base, prefix = ""): Promise<string[]> => {
  const out: string[] = [];
  for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name === ".factory-organize") continue;
    const rel = prefix + e.name;
    if (e.isDirectory()) out.push(...(await tree(path.join(dir, e.name), `${rel}/`)));
    else out.push(rel);
  }
  return out;
};

describe("preview", () => {
  it("plans a move for each file and counts them per folder", async () => {
    await put("deck.pptx");
    await put("report.pdf");
    await put("main.ts");
    await put("chat.md", "**Human:** hi\n**Assistant:** hello");
    const p = await org.preview(base);
    expect(p.blocked).toBeNull();
    expect(p.counts).toEqual({ Presentations: 1, Documents: 1, Code: 1, Chats: 1 });
    expect(p.moves.map((m) => m.to).sort()).toEqual(["Chats/chat.md", "Code/main.ts", "Documents/report.pdf", "Presentations/deck.pptx"]);
    // A preview changes nothing.
    expect(await tree()).toEqual(["chat.md", "deck.pptx", "main.ts", "report.pdf"]);
    expect(await has(".factory-organize")).toBe(false);
  });

  it("leaves alone hidden files, links, folders, and secret-looking files", async () => {
    await put(".env", "A=1");
    await put("id_rsa", "x");
    await put("notes.txt", "token = ghp_abcdefghijklmnopqrstuvwxyz0123456789ab");
    await put("sub/inner.pdf");
    await symlink(path.join(base, "sub"), path.join(base, "link.pdf"));
    await put("ok.pdf");
    const p = await org.preview(base);
    expect(p.moves.map((m) => m.from)).toEqual(["ok.pdf"]);
    expect(p.skipped.map((s) => s.path).sort()).toEqual([".env", "id_rsa", "link.pdf", "notes.txt"]);
    // The text of the secret is never in the answer.
    expect(JSON.stringify(p)).not.toContain("ghp_");
  });

  it("takes a .key file for a presentation, unless what is in it is a private key", async () => {
    await put("Talk.key", "PK\u0003\u0004 not text");
    await put("server.key", "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n");
    await put("server.pem", "anything");
    const p = await org.preview(base);
    expect(p.moves.map((m) => m.to)).toEqual(["Presentations/Talk.key"]);
    expect(p.skipped.map((s) => s.path).sort()).toEqual(["server.key", "server.pem"]);
  });

  it("never overwrites: a taken name gets a number, whatever its case", async () => {
    await put("report.pdf", "new");
    await put("Documents/Report.pdf", "old");
    await put("Report (2).pdf", "other");
    await put("Documents/Report (2).PDF", "old2");
    // On a disk that ignores case this is one file, and the test would not mean what it says.
    if ((await readdir(path.join(base, "Documents"))).length !== 2) return;
    const p = await org.preview(base);
    const to = p.moves.map((m) => m.to).sort();
    // Report.pdf and Report (2).pdf are taken in Documents, whatever their capitals, so neither new file may land on them.
    expect(to.map((t) => t.toLowerCase())).toEqual(["documents/report (2) (2).pdf", "documents/report (3).pdf"]);
  });

  it("gives two files that differ only in case two names", async () => {
    await put("a.pdf");
    await put("A.pdf");
    const to = (await org.preview(base)).moves.map((m) => m.to.toLowerCase());
    // On a disk that ignores case only one of the two can exist here, so this holds for either kind of disk.
    expect(new Set(to).size).toBe(to.length);
  });

  it("reuses an existing folder with other capitals, and does not move what is already in it", async () => {
    await put("documents/old.pdf");
    await put("new.pdf");
    const p = await org.preview(base);
    expect(p.moves.map((m) => m.to)).toEqual(["documents/new.pdf"]);
  });

  it("skips a file when a plain file has the name of its folder", async () => {
    await put("Code", "not a folder");
    await put("main.ts");
    const p = await org.preview(base);
    expect(p.moves.map((m) => m.from)).toEqual(["Code"]);
    expect(p.skipped.find((s) => s.path === "main.ts")?.reason).toMatch(/named Code/);
  });

  it("leaves the folders inside alone", async () => {
    await put("a.pdf");
    await put("sub/b.pdf");
    await put("proj/.git/HEAD", "ref");
    const p = await org.preview(base);
    expect(p.moves.map((m) => m.to)).toEqual(["Documents/a.pdf"]);
  });

  it("stops at the limit without planning anything", async () => {
    for (let i = 0; i < 5; i++) await put(`f${i}.txt`);
    const small = new Organizer({ homeDir: path.join(outer, "h"), maxFiles: 3 });
    const p = await small.preview(base);
    expect(p.tooMany).toBe(true);
    expect(p.moves).toEqual([]);
    await expect(small.apply(base)).rejects.toThrow(/more than 3 files/);
  });

  it("leaves a very large file alone", async () => {
    await put("big.pdf", "0123456789");
    const small = new Organizer({ homeDir: path.join(outer, "h"), maxFileBytes: 5 });
    expect((await small.preview(base)).skipped[0]?.reason).toMatch(/large/);
  });

  it("is blocked for the home folder, a system folder, a bare repository, and a missing folder", async () => {
    const home = new Organizer({ homeDir: base });
    expect((await home.preview(base)).blocked).toMatch(/home folder/);
    expect((await org.preview("/")).blocked).toMatch(/top of a disk/);
    expect((await org.preview("/usr")).blocked).toMatch(/system folder/);
    await mkdir(path.join(base, "refs"));
    await mkdir(path.join(base, "objects"));
    await writeFile(path.join(base, "HEAD"), "ref: refs/heads/main");
    expect((await org.preview(base)).blocked).toMatch(/bare git/);
    await expect(org.preview(path.join(outer, "nope"))).rejects.toMatchObject({ code: "folder-not-found" });
  });

  it("says so when the folder cannot be read", async () => {
    await mkdir(path.join(base, "locked"));
    await chmod(path.join(base, "locked"), 0o000);
    if (process.getuid?.() === 0) return;
    await expect(org.preview(path.join(base, "locked"))).rejects.toMatchObject({ code: "organize-refused" });
  });

  it("keeps files that git tracks where they are", async () => {
    await sh("git", ["init", "--quiet", base]);
    await put("tracked.pdf");
    await sh("git", ["-C", base, "add", "tracked.pdf"]);
    await put("loose.pdf");
    const p = await org.preview(base);
    expect(p.moves.map((m) => m.from)).toEqual(["loose.pdf"]);
    expect(p.skipped).toContainEqual({ path: "tracked.pdf", reason: "git tracks it" });
    expect(p.warnings.join(" ")).toMatch(/git checkout/);
  });

  it("moves nothing in a git checkout when git cannot list what it tracks", async () => {
    await sh("git", ["init", "--quiet", base]);
    await put("README.md");
    const failing = new Organizer({ homeDir: path.join(outer, "h"), run: async () => ({ code: 128, stdout: "", stderr: "fatal: detected dubious ownership" }) });
    const p = await failing.preview(base);
    expect(p.blocked).toMatch(/git could not say/);
    expect(p.moves).toEqual([]);
    await expect(failing.apply(base)).rejects.toMatchObject({ code: "organize-refused" });
    expect(await has("README.md")).toBe(true);
  });
});

describe("apply and undo", () => {
  it("moves the files, then puts every one back and removes the folders it made", async () => {
    await put("deck.pptx", "d");
    await put("report.pdf", "r");
    await put("Documents/old.pdf", "o");
    const preview = await org.preview(base);
    const result = await org.apply(base, { fingerprint: preview.fingerprint });
    expect(result).toMatchObject({ moved: 2, total: 2, failure: null });
    expect(await tree()).toEqual(["Documents/old.pdf", "Documents/report.pdf", "Presentations/deck.pptx"]);
    expect(await readFile(path.join(base, "Documents/report.pdf"), "utf8")).toBe("r");

    const runs = await org.history(base);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ moved: 2, undone: false });

    const undone = await org.undo(base);
    expect(undone).toMatchObject({ restored: 2, skipped: [] });
    expect(await tree()).toEqual(["Documents/old.pdf", "deck.pptx", "report.pdf"]);
    // Presentations was made by this run and is empty again. Documents was there before and stays.
    expect(await has("Presentations")).toBe(false);
    expect(await has("Documents")).toBe(true);
    expect((await org.history(base))[0]?.undone).toBe(true);
    await expect(org.undo(base)).rejects.toThrow(/nothing here to undo/);
  });

  it("refuses when the folder changed after the preview", async () => {
    await put("a.pdf");
    const preview = await org.preview(base);
    await put("b.pdf");
    await expect(org.apply(base, { fingerprint: preview.fingerprint })).rejects.toThrow(/changed after the preview/);
    expect(await tree()).toEqual(["a.pdf", "b.pdf"]);
  });

  it("refuses an acknowledged move when there is nothing to move", async () => {
    await expect(org.apply(base)).rejects.toBeInstanceOf(FactoryError);
  });

  it("keeps a file that was changed after it was moved, and one with its old place taken", async () => {
    await put("a.pdf", "aaa");
    await put("b.pdf", "bbb");
    await put("c.pdf", "ccc");
    await org.apply(base);
    await writeFile(path.join(base, "Documents/a.pdf"), "edited and longer");
    await rm(path.join(base, "Documents/b.pdf"));
    const undone = await org.undo(base);
    expect(undone.restored).toBe(1);
    expect(undone.skipped.map((s) => s.reason).sort()).toEqual(["It is not there any more", "It was changed after it was moved, so it is left where it is"]);
    expect(await tree()).toEqual(["Documents/a.pdf", "c.pdf"]);
  });

  it("does not overwrite something that took the old place", async () => {
    await put("a.pdf", "mine");
    await org.apply(base);
    await put("a.pdf", "someone elses");
    const undone = await org.undo(base);
    expect(undone.skipped[0]?.reason).toMatch(/old place/);
    expect(await readFile(path.join(base, "a.pdf"), "utf8")).toBe("someone elses");
    expect(await readFile(path.join(base, "Documents/a.pdf"), "utf8")).toBe("mine");
  });

  it("stops at the first failure and can still undo what was done", async () => {
    await put("a.pdf");
    await put("b.pdf");
    await put("c.pdf");
    // Turn the second planned file into a folder just before it is moved, as a person editing at the same moment could.
    const planner = new OrganizePlanner({ homeDir: path.join(outer, "h") });
    const real = planner.preview.bind(planner);
    planner.preview = async (f) => {
      const p = await real(f);
      await rm(path.join(base, "b.pdf"));
      await mkdir(path.join(base, "b.pdf"));
      return p;
    };
    const result = await applyOrganize(planner, base);
    expect(result).toMatchObject({ moved: 1, total: 3 });
    expect(result.failure?.path).toBe("b.pdf");
    expect(await has("Documents/a.pdf")).toBe(true);
    expect(await has("c.pdf")).toBe(true);
    expect((await undoOrganize(planner, base)).restored).toBe(1);
    expect(await has("a.pdf")).toBe(true);
  });

  it("skips a record that is not valid JSON, and still lists and undoes the others", async () => {
    await put("a.pdf");
    const r = await org.apply(base);
    await writeFile(path.join(base, ".factory-organize", "broken.json"), "{ not json");
    expect((await org.history(base)).map((h) => h.id)).toEqual([r.id]);
    expect((await org.undo(base)).restored).toBe(1);
  });

  it("does not trust a record that points outside the folder", async () => {
    await put("a.pdf");
    const r = await org.apply(base);
    const file = path.join(base, ".factory-organize", `${r.id}.done.jsonl`);
    await writeFile(file, `${JSON.stringify({ kind: "move", from: "../escaped.pdf", to: "Documents/a.pdf", size: 1, mtimeMs: 0 })}\n`);
    await utimes(path.join(base, "Documents/a.pdf"), 0, 0);
    const undone = await org.undo(base);
    expect(undone.restored).toBe(0);
    expect(undone.skipped[0]?.reason).toMatch(/outside this folder/);
    expect(await has("../escaped.pdf")).toBe(false);
  });

  it("serialises two runs on one folder", async () => {
    await put("a.pdf");
    const results = await Promise.allSettled([org.apply(base), org.apply(base)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });
});
