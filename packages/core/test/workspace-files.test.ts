import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ChangeLog, FactoryHome, checkAttachments, deleteWorkspaceFile, isProtectedPath, listFolder, readMedia, readWorkspaceFile, resolveInside, searchFiles, sha256, writeWorkspaceFile } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

async function project() {
  const base = await tempDir("sf-files-");
  const root = path.join(base, "proj");
  await mkdir(path.join(root, "docs"), { recursive: true });
  await mkdir(path.join(root, ".git"), { recursive: true });
  await writeFile(path.join(root, "README.md"), "# Hello\n");
  await writeFile(path.join(root, "docs", "plan.txt"), "plan\n");
  await writeFile(path.join(root, ".env"), "TOKEN=abc\n");
  await writeFile(path.join(root, ".hidden"), "x");
  const outside = path.join(base, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "secret.txt"), "nope");
  return { base, root, outside };
}

describe("resolveInside", () => {
  it("refuses .., absolute paths and links that lead out", async () => {
    const { root, outside } = await project();
    await symlink(outside, path.join(root, "escape"));
    await expect(resolveInside(root, "../outside/secret.txt")).rejects.toMatchObject({ code: "path-escape" });
    await expect(resolveInside(root, "/etc/passwd")).rejects.toMatchObject({ code: "path-escape" });
    await expect(resolveInside(root, "escape/secret.txt")).rejects.toMatchObject({ code: "path-escape" });
    await expect(resolveInside(root, "docs/../README.md")).rejects.toMatchObject({ code: "path-escape" });
    expect((await resolveInside(root, "docs/plan.txt")).rel).toBe("docs/plan.txt");
  });

  it("keeps secrets and git internals out, by name", async () => {
    const { root } = await project();
    for (const p of [".env", ".env.local", "keys/server.pem", "a/id_rsa", ".git/config", "config/credentials.json"]) {
      expect(isProtectedPath(p), p).toBe(true);
      await expect(resolveInside(root, p)).rejects.toMatchObject({ code: "file-blocked" });
    }
    expect(isProtectedPath("docs/environment.md")).toBe(false);
    expect(isProtectedPath("src/keyboard.ts")).toBe(false);
  });
});

describe("listing and reading", () => {
  it("lists folders first, hides .git and dot files until asked, and marks secrets as protected", async () => {
    const { root } = await project();
    const top = await listFolder(root, "");
    expect(top.entries.map((e) => e.name)).toEqual(["docs", "README.md"]);
    const all = await listFolder(root, "", { showHidden: true });
    expect(all.entries.map((e) => e.name)).toEqual(["docs", ".env", ".hidden", "README.md"]);
    expect(all.entries.find((e) => e.name === ".env")?.protected).toBe(true);
    expect(all.entries.some((e) => e.name === ".git")).toBe(false);
    expect((await listFolder(root, "docs")).entries[0]).toMatchObject({ path: "docs/plan.txt", type: "file" });
  });

  it("reads text with a hash, and will not open a protected file", async () => {
    const { root } = await project();
    const f = await readWorkspaceFile(root, "README.md");
    expect(f).toMatchObject({ kind: "markdown", text: "# Hello\n", hash: sha256("# Hello\n") });
    await expect(readWorkspaceFile(root, ".env")).rejects.toMatchObject({ code: "file-blocked" });
    await expect(readWorkspaceFile(root, "docs")).rejects.toMatchObject({ code: "file-invalid" });
    await expect(readWorkspaceFile(root, "nope.md")).rejects.toMatchObject({ code: "file-not-found" });
  });

  it("serves a picture only when its content is a picture", async () => {
    const { root } = await project();
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    await writeFile(path.join(root, "a.png"), png);
    await writeFile(path.join(root, "fake.png"), "<script>alert(1)</script>");
    expect((await readMedia(root, "a.png")).mime).toBe("image/png");
    await expect(readMedia(root, "fake.png")).rejects.toMatchObject({ code: "file-invalid" });
    expect((await readWorkspaceFile(root, "a.png")).kind).toBe("image");
    expect((await readWorkspaceFile(root, "fake.png")).kind).toBe("text");
  });
});

describe("writing", () => {
  it("creates a new file, makes folders, and refuses to overwrite one it did not read", async () => {
    const { root } = await project();
    const made = await writeWorkspaceFile(root, "notes/new.md", "one", null);
    expect(made).toMatchObject({ path: "notes/new.md", created: true, hash: sha256("one") });
    await expect(writeWorkspaceFile(root, "notes/new.md", "two", null)).rejects.toMatchObject({ code: "file-conflict" });
    await expect(writeWorkspaceFile(root, "notes/new.md", "two", sha256("stale"))).rejects.toMatchObject({ code: "file-conflict" });
    const saved = await writeWorkspaceFile(root, "notes/new.md", "two", made.hash);
    expect(saved.created).toBe(false);
    expect(await readFile(path.join(root, "notes", "new.md"), "utf8")).toBe("two");
    await expect(writeWorkspaceFile(root, "gone.md", "x", sha256("x"))).rejects.toMatchObject({ code: "file-conflict" });
    await expect(writeWorkspaceFile(root, ".env", "x", null)).rejects.toMatchObject({ code: "file-blocked" });
    await expect(writeWorkspaceFile(root, "../x.md", "x", null)).rejects.toMatchObject({ code: "path-escape" });
  });

  it("deletes a file, and not a stale one", async () => {
    const { root } = await project();
    await expect(deleteWorkspaceFile(root, "README.md", sha256("old"))).rejects.toMatchObject({ code: "file-conflict" });
    await deleteWorkspaceFile(root, "README.md", sha256("# Hello\n"));
    await expect(readWorkspaceFile(root, "README.md")).rejects.toMatchObject({ code: "file-not-found" });
    await expect(deleteWorkspaceFile(root, "docs", null)).rejects.toMatchObject({ code: "file-invalid" });
  });
});

describe("search and attachments", () => {
  it("finds files by words in the path, never a secret, a dot folder or node_modules", async () => {
    const { root } = await project();
    await mkdir(path.join(root, "node_modules", "x"), { recursive: true });
    await writeFile(path.join(root, "node_modules", "x", "plan.js"), "");
    await writeFile(path.join(root, "docs", "plan-b.md"), "");
    await writeFile(path.join(root, "credentials.json"), "{}");
    expect((await searchFiles(root, "plan")).map((h) => h.path)).toEqual(["docs/plan.txt", "docs/plan-b.md"]);
    expect(await searchFiles(root, "credentials")).toEqual([]);
    expect((await searchFiles(root, "docs plan")).length).toBe(2);
  });

  it("accepts ordinary files inside the project and nothing else", async () => {
    const { root } = await project();
    expect(await checkAttachments(root, ["docs/plan.txt", "docs/plan.txt", "README.md"])).toEqual(["docs/plan.txt", "README.md"]);
    await expect(checkAttachments(root, ["docs"])).rejects.toMatchObject({ code: "file-invalid" });
    await expect(checkAttachments(root, [".env"])).rejects.toMatchObject({ code: "file-blocked" });
    await expect(checkAttachments(root, ["../x"])).rejects.toMatchObject({ code: "path-escape" });
    await expect(checkAttachments(root, ["missing.txt"])).rejects.toMatchObject({ code: "file-not-found" });
  });
});

describe("change log", () => {
  it("records a change, shows the latest per file, and undoes it only when nothing touched the file since", async () => {
    const { base, root } = await project();
    const home = await FactoryHome.init(path.join(base, "home"));
    const log = new ChangeLog(home);
    await writeFile(path.join(root, "a.md"), "after");
    const edit = await log.record(root, { conversation: "c1", path: "a.md", before: "before", after: "after" });
    expect(edit.action).toBe("edited");
    expect((await log.latestByPath(root))["a.md"]).toMatchObject({ id: edit.id, action: "edited" });
    expect(JSON.stringify(await log.list(root))).not.toContain("before");

    await writeFile(path.join(root, "a.md"), "someone else");
    await expect(log.undo(root, edit.id)).rejects.toMatchObject({ code: "file-conflict" });
    await writeFile(path.join(root, "a.md"), "after");
    await log.undo(root, edit.id);
    expect(await readFile(path.join(root, "a.md"), "utf8")).toBe("before");
    expect((await log.latestByPath(root))["a.md"]).toBeUndefined();
    await expect(log.undo(root, edit.id)).rejects.toMatchObject({ code: "file-conflict" });
  });

  it("undoes a created file by removing it", async () => {
    const { base, root } = await project();
    const log = new ChangeLog(await FactoryHome.init(path.join(base, "home")));
    await writeFile(path.join(root, "new.md"), "x");
    const c = await log.record(root, { conversation: "c1", path: "new.md", before: null, after: "x" });
    expect(c.action).toBe("created");
    await log.undo(root, c.id);
    await expect(readFile(path.join(root, "new.md"))).rejects.toThrow();
  });
});
