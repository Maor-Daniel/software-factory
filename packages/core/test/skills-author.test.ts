import { chmod, lstat, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type CloneFn,
  FactoryHome,
  type GithubSource,
  type SkillScope,
  type SkillsContext,
  buildSkillMd,
  cloneFromGithub,
  createSkill,
  deleteSkillFile,
  discoverGithubSkills,
  getSkillDetail,
  importGithubSkills,
  importSkillFolder,
  installSkill,
  inventory,
  parseGithubSource,
  parseSkillMd,
  readSkillFile,
  saveProject,
  setLocalPath,
  writeSkillFile,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const GLOBAL: SkillScope = { kind: "global" };
const WEB: SkillScope = { kind: "project", project: "acme-web" };
const md = (name: string, description = "Does a thing") => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

async function setup() {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  const globalDir = path.join(base, "claude", "skills");
  await mkdir(globalDir, { recursive: true });
  const ctx: SkillsContext = { home, globalDir };
  return { base, home, globalDir, ctx };
}

async function folder(parent: string, name: string, files: Record<string, string> = {}) {
  const root = path.join(parent, name);
  for (const [rel, text] of Object.entries({ "SKILL.md": md(name), ...files })) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}

const store = (ctx: SkillsContext, name: string, scope: SkillScope = GLOBAL) => (scope.kind === "global" ? ctx.home.resolve("skills", "global", name) : ctx.home.resolve("skills", "projects", scope.project, name));
const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;

describe("buildSkillMd", () => {
  it("writes the frontmatter every skill needs and then the instructions, and what it writes is a valid skill", () => {
    const text = buildSkillMd({ name: "write-tests", description: "Use when asked to add tests", body: "# Write tests\n\n1. Read the code.\n" });
    expect(text).toBe("---\nname: write-tests\ndescription: Use when asked to add tests\n---\n\n# Write tests\n\n1. Read the code.\n");
    expect(parseSkillMd(text, "write-tests")).toMatchObject({ name: "write-tests", description: "Use when asked to add tests", problems: [] });
  });

  it("quotes what needs it and keeps a long description on one line, so what comes back is exactly what went in", () => {
    for (const description of ["Use when: asked to test", "- starts with a dash", "has a # hash and 'quotes' and \"double\"", "yes", "123", `${"long words ".repeat(40)}end`, "über naïve 日本語"]) {
      const text = buildSkillMd({ name: "x", description, body: "body" });
      expect(parseSkillMd(text, "x").description, description).toBe(description.trim());
      // Four lines of frontmatter, whatever the description: the description is never folded over several lines.
      expect(text.split("\n").indexOf("---", 1), description).toBe(3);
    }
  });

  it("folds line breaks in the description into spaces, and tidies the body's line endings", () => {
    const text = buildSkillMd({ name: "x", description: "one\n  two\r\nthree", body: "\r\nline\r\n\r\n" });
    expect(parseSkillMd(text, "x").description).toBe("one two three");
    expect(text.endsWith("\n\nline\n")).toBe(true);
    expect(text).not.toContain("\r");
  });
});

describe("createSkill", () => {
  it("makes a skill in the factory, in the scope that was chosen, and does not install it", async () => {
    const { ctx, globalDir } = await setup();
    await createSkill(ctx, GLOBAL, { name: "write-tests", description: "Use when asked to add tests", body: "# Write tests\n" });
    expect(await readFile(path.join(store(ctx, "write-tests"), "SKILL.md"), "utf8")).toContain("name: write-tests");
    expect(await readdir(globalDir)).toEqual([]);
    const row = (await inventory(ctx)).rows.find((r) => r.name === "write-tests");
    expect(row).toMatchObject({ source: "factory", inStore: true });
    expect(row?.problems).toEqual([]);
  });

  it("can be made for a project, and can then be installed like any other skill", async () => {
    const { base, home, ctx } = await setup();
    const checkout = path.join(base, "code", "acme-web");
    await mkdir(checkout, { recursive: true });
    await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
    await setLocalPath(home, "acme-web", checkout);
    await createSkill(ctx, WEB, { name: "lint-first", description: "Use before committing", body: "Run the linter." });
    expect(await stat(store(ctx, "lint-first", WEB))).toBeTruthy();
    await installSkill(ctx, WEB, "lint-first");
    expect(await readFile(path.join(checkout, ".claude", "skills", "lint-first", "SKILL.md"), "utf8")).toContain("Run the linter.");
  });

  it("refuses a name that is not one, a name another tool manages and a name the factory already has", async () => {
    const { ctx } = await setup();
    const ok = { description: "d", body: "b" };
    for (const name of ["", "has space", "../escape", "a/b", ".hidden", "x".repeat(101)]) {
      await expect(createSkill(ctx, GLOBAL, { ...ok, name }), name).rejects.toMatchObject({ code: "invalid-name" });
    }
    for (const name of ["no-mistakes", "synced"]) await expect(createSkill(ctx, GLOBAL, { ...ok, name })).rejects.toMatchObject({ code: "skill-blocked" });
    await createSkill(ctx, GLOBAL, { ...ok, name: "dup" });
    await expect(createSkill(ctx, GLOBAL, { ...ok, name: "dup" })).rejects.toMatchObject({ code: "skill-exists" });
    expect((await readdir(ctx.home.resolve("skills", "global"))).filter((n) => n.startsWith("."))).toEqual([]);
  });

  it("needs a description and instructions, and a project that exists", async () => {
    const { ctx } = await setup();
    await expect(createSkill(ctx, GLOBAL, { name: "a", description: "  ", body: "b" })).rejects.toMatchObject({ code: "skill-invalid", message: expect.stringContaining("says when the agent should use it") });
    await expect(createSkill(ctx, GLOBAL, { name: "a", description: "d", body: "\n " })).rejects.toMatchObject({ code: "skill-invalid", message: expect.stringContaining("instructions") });
    await expect(createSkill(ctx, WEB, { name: "a", description: "d", body: "b" })).rejects.toMatchObject({ code: "project-invalid" });
  });

  it("refuses a skill that is too big, and one with a secret in it, without naming the secret, and leaves nothing behind", async () => {
    const { ctx } = await setup();
    await expect(createSkill(ctx, GLOBAL, { name: "big", description: "d", body: "x".repeat(300 * 1024) })).rejects.toMatchObject({ code: "skill-invalid", message: expect.stringContaining("256 KiB") });
    const err = await createSkill(ctx, GLOBAL, { name: "leaky", description: "d", body: `Use ${secret} to deploy` }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "skill-invalid", message: expect.stringContaining("secret") });
    expect((err as Error).message).not.toContain(secret);
    expect(await readdir(ctx.home.resolve("skills", "global")).catch(() => [])).toEqual([]);
  });
});

describe("importSkillFolder", () => {
  it("copies a skill folder, with its files and its executable bit, into the factory and leaves the folder as it was", async () => {
    const { base, ctx } = await setup();
    const src = await folder(path.join(base, "elsewhere"), "pdf-tools", { "scripts/run.sh": "#!/bin/sh\necho hi\n", "references/notes.md": "# notes\n" });
    await chmod(path.join(src, "scripts", "run.sh"), 0o755);

    expect(await importSkillFolder(ctx, GLOBAL, src)).toEqual({ name: "pdf-tools", files: 3 });
    const dest = store(ctx, "pdf-tools");
    expect(await readFile(path.join(dest, "references", "notes.md"), "utf8")).toBe("# notes\n");
    expect((await stat(path.join(dest, "scripts", "run.sh"))).mode & 0o111).not.toBe(0);
    expect(await readFile(path.join(src, "SKILL.md"), "utf8")).toBe(md("pdf-tools"));
    // Not installed: only the factory has it.
    expect((await inventory(ctx)).rows.find((r) => r.name === "pdf-tools")).toMatchObject({ inStore: true, state: "missing" });
  });

  it("takes the skill's name from its SKILL.md, whatever the folder is called", async () => {
    const { base, ctx } = await setup();
    const src = await folder(path.join(base, "elsewhere"), "checkout-of-it", {});
    await writeFile(path.join(src, "SKILL.md"), md("real-name"));
    expect((await importSkillFolder(ctx, GLOBAL, src)).name).toBe("real-name");
    expect(await readdir(ctx.home.resolve("skills", "global"))).toEqual(["real-name"]);
  });

  it("follows a link that the person named, to the folder it leads to, but refuses a link inside the skill", async () => {
    const { base, ctx } = await setup();
    const real = await folder(path.join(base, "real"), "linked-skill");
    await mkdir(path.join(base, "links"), { recursive: true });
    await symlink(real, path.join(base, "links", "pointer"));
    expect((await importSkillFolder(ctx, GLOBAL, path.join(base, "links", "pointer"))).name).toBe("linked-skill");

    const bad = await folder(path.join(base, "elsewhere"), "has-link");
    await symlink("/etc/hosts", path.join(bad, "hosts"));
    await expect(importSkillFolder(ctx, GLOBAL, bad)).rejects.toMatchObject({ code: "skill-unsafe", message: expect.stringContaining("symlink") });
    expect(await readdir(ctx.home.resolve("skills", "global"))).toEqual(["linked-skill"]);
  });

  it("says what is wrong with a folder that cannot be a skill", async () => {
    const { base, ctx } = await setup();
    await mkdir(path.join(base, "empty"), { recursive: true });
    const noFront = await folder(path.join(base, "e"), "no-front");
    await writeFile(path.join(noFront, "SKILL.md"), "# just text\n");
    const badName = await folder(path.join(base, "e"), "bad-name");
    await writeFile(path.join(badName, "SKILL.md"), md("not valid!"));
    const plain = path.join(base, "plain.txt");
    await writeFile(plain, "x");
    const cases: [string, string][] = [
      [path.join(base, "empty"), "there is no SKILL.md"],
      [noFront, "frontmatter"],
      [badName, "can only use letters"],
      [plain, "Not a folder"],
      [path.join(base, "nope"), "Not a folder"],
    ];
    for (const [dir, message] of cases) await expect(importSkillFolder(ctx, GLOBAL, dir), dir).rejects.toMatchObject({ message: expect.stringContaining(message) });
  });

  it("refuses a skill with a secret in any file, one the factory has, and a name another tool manages", async () => {
    const { base, ctx } = await setup();
    const leaky = await folder(path.join(base, "e"), "leaky", { "scripts/deploy.sh": `export TOKEN=${secret}\n` });
    const err = await importSkillFolder(ctx, GLOBAL, leaky).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "skill-invalid", message: expect.stringContaining("scripts/deploy.sh:1") });
    expect((err as Error).message).not.toContain(secret);

    const fine = await folder(path.join(base, "e"), "fine");
    await importSkillFolder(ctx, GLOBAL, fine);
    await expect(importSkillFolder(ctx, GLOBAL, fine)).rejects.toMatchObject({ code: "skill-exists" });
    const tool = await folder(path.join(base, "e"), "tool");
    await writeFile(path.join(tool, "SKILL.md"), md("no-mistakes"));
    await expect(importSkillFolder(ctx, GLOBAL, tool)).rejects.toMatchObject({ code: "skill-blocked" });
    expect((await readdir(ctx.home.resolve("skills", "global"))).sort()).toEqual(["fine"]);
  });
});

describe("a skill's files", () => {
  async function withSkill(files: Record<string, string> = { "references/guide.md": "# Guide\n", "scripts/run.sh": "#!/bin/sh\n" }) {
    const s = await setup();
    const src = await folder(path.join(s.base, "e"), "my-skill", files);
    await chmod(path.join(src, "scripts", "run.sh"), 0o755).catch(() => undefined);
    await importSkillFolder(s.ctx, GLOBAL, src);
    return s;
  }

  it("shows a file's text, and says when it is binary or too large to show, with its size", async () => {
    const { ctx } = await withSkill();
    await writeFile(path.join(store(ctx, "my-skill"), "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    await writeFile(path.join(store(ctx, "my-skill"), "big.txt"), "x".repeat(300 * 1024));
    expect(await readSkillFile(ctx, GLOBAL, "my-skill", "references/guide.md")).toEqual({ path: "references/guide.md", size: 8, executable: false, text: "# Guide\n", binary: false, tooLarge: false, editable: true });
    expect(await readSkillFile(ctx, GLOBAL, "my-skill", "logo.png")).toMatchObject({ text: null, binary: true, tooLarge: false, size: 7 });
    expect(await readSkillFile(ctx, GLOBAL, "my-skill", "big.txt")).toMatchObject({ text: null, binary: false, tooLarge: true });
    expect((await readSkillFile(ctx, GLOBAL, "my-skill", "scripts/run.sh")).executable).toBe(true);
  });

  it("only shows a file the skill really has, so no path can be made to reach something else", async () => {
    const { ctx, base } = await withSkill();
    await writeFile(path.join(base, "outside.txt"), "outside");
    for (const rel of ["../../outside.txt", "/etc/hosts", "references/../../skills", "nope.md", "references", "", "SKILL.md/../x"]) {
      await expect(readSkillFile(ctx, GLOBAL, "my-skill", rel), rel).rejects.toMatchObject({ code: "skill-not-found" });
    }
    await expect(readSkillFile(ctx, GLOBAL, "no-such-skill", "SKILL.md")).rejects.toMatchObject({ code: "skill-not-found" });
    await expect(readSkillFile(ctx, GLOBAL, "../x", "SKILL.md")).rejects.toMatchObject({ code: "invalid-name" });
  });

  it("shows the files of a skill that is only in the skill folder, and does not let them be changed", async () => {
    const { ctx, globalDir } = await setup();
    await folder(globalDir, "outside-skill", { "notes.md": "# notes\n" });
    expect(await readSkillFile(ctx, GLOBAL, "outside-skill", "notes.md")).toMatchObject({ text: "# notes\n", editable: false });
    await expect(writeSkillFile(ctx, GLOBAL, "outside-skill", "notes.md", "changed")).rejects.toMatchObject({ code: "skill-blocked", message: expect.stringContaining("Adopt it first") });
    await expect(deleteSkillFile(ctx, GLOBAL, "outside-skill", "notes.md")).rejects.toMatchObject({ code: "skill-blocked" });
    expect(await readFile(path.join(globalDir, "outside-skill", "notes.md"), "utf8")).toBe("# notes\n");
  });

  it("does not show the files of a skill that another tool or the app manages", async () => {
    const { ctx, globalDir } = await setup();
    for (const managed of ["synced", "no-mistakes"]) {
      await folder(globalDir, managed, { "private.md": "not for the screen" });
      await expect(readSkillFile(ctx, GLOBAL, managed, "private.md"), managed).rejects.toMatchObject({ code: "skill-blocked", message: expect.stringContaining("managed by something else") });
    }
  });

  it("refuses a file that would take a skill over its size limit, counting every file in it", async () => {
    const { ctx } = await withSkill();
    for (let i = 0; i < 19; i++) await writeFile(path.join(store(ctx, "my-skill"), `part${i}.txt`), "x".repeat(256 * 1024));
    await expect(writeSkillFile(ctx, GLOBAL, "my-skill", "last.txt", "x".repeat(250 * 1024))).resolves.toEqual({ created: true });
    await expect(writeSkillFile(ctx, GLOBAL, "my-skill", "one-more.txt", "x".repeat(100 * 1024))).rejects.toMatchObject({ message: expect.stringContaining("at most 5 MiB") });
    // Changing a file that is already there is not adding to the skill's size.
    await expect(writeSkillFile(ctx, GLOBAL, "my-skill", "last.txt", "x".repeat(10))).resolves.toEqual({ created: false });
  });

  it("edits a file in the factory's copy, keeps its executable bit, and the skill then shows as changed", async () => {
    const { ctx } = await withSkill();
    await installSkill(ctx, GLOBAL, "my-skill");
    expect(await writeSkillFile(ctx, GLOBAL, "my-skill", "scripts/run.sh", "#!/bin/sh\necho changed\n")).toEqual({ created: false });
    expect(await readFile(path.join(store(ctx, "my-skill"), "scripts", "run.sh"), "utf8")).toContain("changed");
    expect((await stat(path.join(store(ctx, "my-skill"), "scripts", "run.sh"))).mode & 0o111).not.toBe(0);
    const detail = await getSkillDetail(ctx, GLOBAL, "my-skill");
    expect(detail.row.state).toBe("outdated");
    expect(detail.diffs.map((d) => d.path)).toEqual(["scripts/run.sh"]);
  });

  it("adds a new file, in a new folder if need be, and a new file is not executable", async () => {
    const { ctx } = await withSkill();
    expect(await writeSkillFile(ctx, GLOBAL, "my-skill", "references/deep/more.md", "# more\n")).toEqual({ created: true });
    expect(await readFile(path.join(store(ctx, "my-skill"), "references", "deep", "more.md"), "utf8")).toBe("# more\n");
    expect((await stat(path.join(store(ctx, "my-skill"), "references", "deep", "more.md"))).mode & 0o111).toBe(0);
    expect((await readSkillFile(ctx, GLOBAL, "my-skill", "references/deep/more.md")).editable).toBe(true);
  });

  it("checks SKILL.md the same way it is always checked", async () => {
    const { ctx } = await withSkill();
    await expect(writeSkillFile(ctx, GLOBAL, "my-skill", "SKILL.md", "# no frontmatter")).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(writeSkillFile(ctx, GLOBAL, "my-skill", "SKILL.md", md("other-name"))).rejects.toMatchObject({ code: "skill-invalid", message: expect.stringContaining("does not match") });
    await writeSkillFile(ctx, GLOBAL, "my-skill", "SKILL.md", md("my-skill", "A better description"));
    expect((await readSkillFile(ctx, GLOBAL, "my-skill", "SKILL.md")).text).toContain("A better description");
  });

  it("refuses a name for a new file that could reach outside the skill, or hide in it", async () => {
    const { ctx } = await withSkill();
    const names = ["../x.md", "a/../../x.md", "/abs.md", ".hidden.md", ".git/config", "a/.b/c.md", "a\\b.md", "a b.md", "d1/d2/d3/d4/d5/d6/f.md", `${"a".repeat(101)}.md`, "", "name\0.md", "..", "."];
    for (const rel of names) {
      await expect(writeSkillFile(ctx, GLOBAL, "my-skill", rel, "text"), JSON.stringify(rel)).rejects.toMatchObject({ code: expect.stringMatching(/^skill-/) });
    }
    expect((await readdir(path.join(store(ctx, "my-skill"), ".."))).filter((n) => n !== "my-skill")).toEqual([]);
    // A file cannot be made where a folder is, or inside a file.
    await expect(writeSkillFile(ctx, GLOBAL, "my-skill", "references", "text")).rejects.toMatchObject({ message: expect.stringContaining("is a folder") });
    await expect(writeSkillFile(ctx, GLOBAL, "my-skill", "references/guide.md/inside.md", "text")).rejects.toMatchObject({ message: expect.stringContaining("is a file") });
  });

  it("refuses text with a secret, binary data, a file that is too big and a skill that would have too many files", async () => {
    const { ctx } = await withSkill();
    const err = await writeSkillFile(ctx, GLOBAL, "my-skill", "scripts/deploy.sh", `TOKEN=${secret}\n`).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "skill-invalid", message: expect.stringContaining("secret") });
    expect((err as Error).message).not.toContain(secret);
    await expect(writeSkillFile(ctx, GLOBAL, "my-skill", "a.bin", "a\0b")).rejects.toMatchObject({ message: expect.stringContaining("Only text") });
    await expect(writeSkillFile(ctx, GLOBAL, "my-skill", "big.md", "x".repeat(257 * 1024))).rejects.toMatchObject({ message: expect.stringContaining("256 KiB") });
    for (let i = 0; i < 497; i++) await writeFile(path.join(store(ctx, "my-skill"), `f${i}.txt`), "x");
    await expect(writeSkillFile(ctx, GLOBAL, "my-skill", "one-too-many.md", "x")).rejects.toMatchObject({ message: expect.stringContaining("at most 500 files") });
  });

  it("will not edit a file that is binary or too big, or follow a link, and says which", async () => {
    const { ctx } = await withSkill();
    await writeFile(path.join(store(ctx, "my-skill"), "logo.png"), Buffer.from([0x89, 0x50, 0, 1]));
    await expect(writeSkillFile(ctx, GLOBAL, "my-skill", "logo.png", "text")).rejects.toMatchObject({ message: expect.stringContaining("not a text file") });
    await symlink("/etc/hosts", path.join(store(ctx, "my-skill"), "link.md"));
    await expect(writeSkillFile(ctx, GLOBAL, "my-skill", "link.md", "text")).rejects.toMatchObject({ code: "skill-unsafe" });
    expect((await lstat(path.join(store(ctx, "my-skill"), "link.md"))).isSymbolicLink()).toBe(true);
  });

  it("deletes a file and the folders it leaves empty, but never SKILL.md or a file that is not there", async () => {
    const { ctx } = await withSkill({ "references/deep/only.md": "x", "references/guide.md": "g", "scripts/run.sh": "#!/bin/sh\n" });
    await deleteSkillFile(ctx, GLOBAL, "my-skill", "references/deep/only.md");
    expect(await readdir(path.join(store(ctx, "my-skill"), "references"))).toEqual(["guide.md"]);
    await deleteSkillFile(ctx, GLOBAL, "my-skill", "references/guide.md");
    expect(await readdir(store(ctx, "my-skill"))).toEqual(["SKILL.md", "scripts"]);
    await expect(deleteSkillFile(ctx, GLOBAL, "my-skill", "SKILL.md")).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(deleteSkillFile(ctx, GLOBAL, "my-skill", "nope.md")).rejects.toMatchObject({ code: "skill-not-found" });
    await expect(deleteSkillFile(ctx, GLOBAL, "my-skill", "../../x")).rejects.toMatchObject({ code: "skill-not-found" });
    expect(await stat(store(ctx, "my-skill"))).toBeTruthy();
  });
});

describe("parseGithubSource", () => {
  it("reads a repository from every way a person writes one", () => {
    const plain = { owner: "acme", repo: "skills", ref: null, path: null };
    for (const text of ["acme/skills", "  acme/skills  ", "acme/skills/", "github.com/acme/skills", "https://github.com/acme/skills", "https://github.com/acme/skills/", "https://www.github.com/acme/skills", "https://github.com/acme/skills.git", "HTTPS://GitHub.com/acme/skills"]) {
      expect(parseGithubSource(text), text).toEqual(plain);
    }
    expect(parseGithubSource("acme/skills/skills/pdf")).toEqual({ owner: "acme", repo: "skills", ref: null, path: "skills/pdf" });
    expect(parseGithubSource("https://github.com/acme/skills/tree/main")).toEqual({ owner: "acme", repo: "skills", ref: "main", path: null });
    expect(parseGithubSource("https://github.com/acme/skills/tree/v1.2/skills/pdf")).toEqual({ owner: "acme", repo: "skills", ref: "v1.2", path: "skills/pdf" });
    expect(parseGithubSource("a-b/my.repo_1")).toEqual({ owner: "a-b", repo: "my.repo_1", ref: null, path: null });
  });

  it("refuses anything that is not a GitHub repository, and anything that could be read by git as something else", () => {
    const bad = [
      "", "acme", "/skills", "acme/", "ftp://github.com/acme/skills", "git@github.com:acme/skills.git", "ssh://git@github.com/acme/skills",
      "file:///etc/passwd", "https://gitlab.com/acme/skills", "https://github.com.evil.example/acme/skills", "https://evil.example/github.com/acme/skills",
      "--upload-pack=touch /tmp/x", "-acme/skills", "acme/skills --depth=1", "acme/skills?x=1", "acme/skills#readme", "acme\\skills", "user:pw@github.com/acme/skills",
      "https://github.com/acme/skills/tree/-bad", "https://github.com/acme/skills/tree/", "acme/../skills", "../acme/skills", "acme/skills/../x", "acme/skills/.hidden", "a-/skills/x y",
      "-/skills", `${"a".repeat(40)}/skills`, "acme/..", "acme/.", `acme/${"r".repeat(101)}`, "https://github.com/acme/skills/tree/ma in", "https://github.com/acme/skills/tree/ref..bad", "https://github.com/acme/skills/tree/ref.", "https://github.com/acme/skills/tree/ref.lock",
    ];
    for (const text of bad) expect(() => parseGithubSource(text), JSON.stringify(text)).toThrowError(expect.objectContaining({ code: "skill-invalid" }));
  });
});

describe("skills on GitHub", () => {
  /** A stand-in for git: puts a repository's files where the real clone would. */
  function repo(files: Record<string, string>, seen: GithubSource[] = []): CloneFn {
    return async (source, dest) => {
      seen.push(source);
      for (const [rel, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(dest, rel)), { recursive: true });
        await writeFile(path.join(dest, rel), text);
      }
      await mkdir(path.join(dest, ".git"), { recursive: true });
    };
  }
  const source: GithubSource = { owner: "acme", repo: "skills", ref: null, path: null };
  const files = {
    "README.md": "# repo\n",
    "skills/pdf/SKILL.md": md("pdf", "Work with PDF files"),
    "skills/pdf/scripts/extract.py": "print('x')\n",
    "skills/pdf/references/forms.md": "# forms\n",
    "skills/docx/SKILL.md": md("docx", "Work with Word files"),
    "tools/not-a-skill/readme.md": "x",
    "node_modules/dep/SKILL.md": md("in-node-modules"),
    ".git/hooks/SKILL.md": md("in-git"),
    "deep/a/b/c/d/e/SKILL.md": md("too-deep"),
  };

  it("finds the skills in a repository and says what each is, without keeping anything", async () => {
    const { ctx } = await setup();
    const found = await discoverGithubSkills(ctx, GLOBAL, source, repo(files));
    expect(found).toEqual([
      { path: "skills/docx", name: "docx", description: "Work with Word files", problems: [], files: 1, bytes: md("docx", "Work with Word files").length, exists: false },
      { path: "skills/pdf", name: "pdf", description: "Work with PDF files", problems: [], files: 3, bytes: expect.any(Number), exists: false },
    ]);
    expect(await readdir(ctx.home.resolve("skills", "global")).catch(() => [])).toEqual([]);
  });

  it("does not look inside a skill for more skills, in node_modules or .git, or deeper than a few folders", async () => {
    const { ctx } = await setup();
    const found = await discoverGithubSkills(ctx, GLOBAL, source, repo({ ...files, "skills/pdf/references/nested/SKILL.md": md("nested") }));
    expect(found.map((f) => f.name)).toEqual(["docx", "pdf"]);
  });

  it("can look in one folder of the repository, and says so when there is none", async () => {
    const { ctx } = await setup();
    const found = await discoverGithubSkills(ctx, GLOBAL, { ...source, path: "skills/pdf" }, repo(files));
    expect(found.map((f) => [f.name, f.path])).toEqual([["pdf", "skills/pdf"]]);
    await expect(discoverGithubSkills(ctx, GLOBAL, { ...source, path: "nope" }, repo(files))).rejects.toMatchObject({ code: "skill-not-found" });
  });

  it("marks a skill the factory already has, and one that cannot be imported, with the reason", async () => {
    const { ctx } = await setup();
    await createSkill(ctx, GLOBAL, { name: "pdf", description: "mine", body: "mine" });
    const found = await discoverGithubSkills(
      ctx,
      GLOBAL,
      source,
      repo({ ...files, "skills/broken/SKILL.md": "# no frontmatter", "skills/pdf/link": "x", "skills/mismatch/SKILL.md": md("other") }),
    );
    const byPath = Object.fromEntries(found.map((f) => [f.path, f]));
    expect(byPath["skills/pdf"]?.exists).toBe(true);
    expect(byPath["skills/docx"]?.exists).toBe(false);
    expect(byPath["skills/broken"]?.problems[0]).toContain("frontmatter");
    expect(byPath["skills/mismatch"]).toMatchObject({ name: "other", problems: [] });
  });

  it("brings the chosen skills in with all their files, and installs none of them", async () => {
    const { ctx, globalDir } = await setup();
    const seen: GithubSource[] = [];
    const res = await importGithubSkills(ctx, GLOBAL, { ...source, ref: "main" }, ["pdf"], repo(files, seen));
    expect(res).toEqual({ imported: ["pdf"], skipped: [] });
    expect(seen).toEqual([{ ...source, ref: "main" }]);
    expect(await readFile(path.join(store(ctx, "pdf"), "references", "forms.md"), "utf8")).toBe("# forms\n");
    expect(await readFile(path.join(store(ctx, "pdf"), "scripts", "extract.py"), "utf8")).toBe("print('x')\n");
    expect(await readdir(store(ctx, "pdf"))).not.toContain(".git");
    expect(await readdir(globalDir)).toEqual([]);
    expect(await readdir(ctx.home.resolve("skills", "global"))).toEqual(["pdf"]);
  });

  it("asks for each name once, so choosing a skill twice does not report it as already there", async () => {
    const { ctx } = await setup();
    expect(await importGithubSkills(ctx, GLOBAL, source, ["pdf", "pdf", "docx", "pdf"], repo(files))).toEqual({ imported: ["pdf", "docx"], skipped: [] });
  });

  it("never writes outside the factory's store, whatever name a skill in a repository gives itself", async () => {
    const { base, ctx } = await setup();
    const evil: Record<string, string> = {};
    for (const [i, name] of ["../escape", "..", "a/b", "/abs", ".hidden", "name with space"].entries()) evil[`skills/e${i}/SKILL.md`] = `---\nname: ${JSON.stringify(name)}\ndescription: d\n---\n\nbody\n`;
    const names = ["../escape", "..", "a/b", "/abs", ".hidden", "name with space"];
    const found = await discoverGithubSkills(ctx, GLOBAL, source, repo(evil));
    expect(found.every((f) => f.problems.length > 0 && !f.exists)).toBe(true);
    const res = await importGithubSkills(ctx, GLOBAL, source, names, repo(evil));
    expect(res.imported).toEqual([]);
    expect(res.skipped).toHaveLength(names.length);
    for (const s of res.skipped) expect(s.reason).toContain("can only use letters");
    expect(await readdir(base)).toEqual(["claude", "home"]);
    expect(await readdir(ctx.home.resolve("skills", "global")).catch(() => [])).toEqual([]);
    expect(await stat(path.join(ctx.home.root, "skills", "escape")).catch(() => null)).toBeNull();
  });

  it("goes on with the others when one cannot be imported, and says why for each", async () => {
    const { ctx } = await setup();
    await createSkill(ctx, GLOBAL, { name: "docx", description: "mine", body: "mine" });
    const res = await importGithubSkills(
      ctx,
      GLOBAL,
      source,
      ["pdf", "docx", "missing", "leaky", "pdf"],
      repo({ ...files, "skills/leaky/SKILL.md": md("leaky"), "skills/leaky/run.sh": `TOKEN=${secret}\n`, "other/pdf/SKILL.md": md("pdf") }),
    );
    // pdf is in the repository twice, so it is not guessed at.
    expect(res.imported).toEqual([]);
    expect(Object.fromEntries(res.skipped.map((s) => [s.name, s.reason]))).toMatchObject({
      pdf: "the repository has 2 skills with that name",
      docx: expect.stringContaining("already has a skill named docx"),
      missing: "it is not in that repository",
      leaky: expect.stringContaining("appears to contain secrets"),
    });
    expect(JSON.stringify(res)).not.toContain(secret);
    expect(await readdir(ctx.home.resolve("skills", "global"))).toEqual(["docx"]);
  });

  it("needs at least one name, a project that exists, and removes its temporary clone however it ends", async () => {
    const { ctx } = await setup();
    await expect(importGithubSkills(ctx, GLOBAL, source, [], repo(files))).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(importGithubSkills(ctx, WEB, source, ["pdf"], repo(files))).rejects.toMatchObject({ code: "project-invalid" });
    await expect(discoverGithubSkills(ctx, WEB, source, repo(files))).rejects.toMatchObject({ code: "project-invalid" });

    let clonedInto = "";
    const failing: CloneFn = async (_s, dest) => {
      clonedInto = path.dirname(dest);
      await mkdir(dest, { recursive: true });
      throw new Error("network down");
    };
    await expect(discoverGithubSkills(ctx, GLOBAL, source, failing)).rejects.toThrow("network down");
    await expect(stat(clonedInto)).rejects.toThrow();

    let okInto = "";
    await discoverGithubSkills(ctx, GLOBAL, source, async (s, dest) => {
      okInto = path.dirname(dest);
      await repo(files)(s, dest);
    });
    await expect(stat(okInto)).rejects.toThrow();
  });
});

describe("the real clone", () => {
  /** A stand-in git that records how it was started and makes the folder it was told to, so nothing touches the network. */
  async function standInGit(exit = 0, stderr = "") {
    const bin = await tempDir("sf-git-");
    const log = path.join(bin, "log.txt");
    await writeFile(
      path.join(bin, "git"),
      `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${log}"\nenv | sort >> "${log}.env"\nif [ ${exit} -ne 0 ]; then echo "${stderr}" >&2; exit ${exit}; fi\nfor last; do :; done\nmkdir -p "$last"\n`,
    );
    await chmod(path.join(bin, "git"), 0o755);
    return { bin, log };
  }
  async function withPath<T>(bin: string, work: () => Promise<T>): Promise<T> {
    const before = { PATH: process.env.PATH, GITHUB_TOKEN: process.env.GITHUB_TOKEN, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
    process.env.PATH = `${bin}:${before.PATH}`;
    process.env.GITHUB_TOKEN = "ghp_should_not_reach_git";
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-reach-git";
    try {
      return await work();
    } finally {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it("fetches a shallow copy of a public repository over https only, with no prompt and no hook, and says nothing else to git", async () => {
    const { bin, log } = await standInGit();
    const dest = path.join(await tempDir(), "repo");
    await withPath(bin, () => cloneFromGithub({ owner: "acme", repo: "skills", ref: null, path: null }, dest));
    const args = (await readFile(log, "utf8")).trim().split("\n");
    expect(args).toEqual(["-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "clone", "--quiet", "--depth", "1", "--single-branch", "--no-tags", "--", "https://github.com/acme/skills.git", dest]);
    const env = await readFile(`${log}.env`, "utf8");
    expect(env).toContain("GIT_TERMINAL_PROMPT=0");
    expect(env).toContain("GIT_ALLOW_PROTOCOL=https");
    expect(env).not.toContain("ghp_should_not_reach_git");
    expect(env).not.toContain("sk-ant-should-not-reach-git");
  });

  it("asks for the branch or tag that was named, as an option's value and never as an option", async () => {
    const { bin, log } = await standInGit();
    await withPath(bin, () => cloneFromGithub({ owner: "acme", repo: "skills", ref: "v1.2", path: null }, path.join("/tmp", `sf-never-${Date.now()}`)));
    const args = (await readFile(log, "utf8")).trim().split("\n");
    expect(args.slice(args.indexOf("--branch"), args.indexOf("--branch") + 2)).toEqual(["--branch", "v1.2"]);
    expect(args.indexOf("--branch")).toBeLessThan(args.indexOf("--"));
    await rm(args[args.length - 1] as string, { recursive: true, force: true });
  });

  it("says in words that the repository could not be had, and that it has to be public", async () => {
    const { bin } = await standInGit(128, "fatal: repository 'https://github.com/acme/nope.git/' not found");
    const err = await withPath(bin, () => cloneFromGithub({ owner: "acme", repo: "nope", ref: "dev", path: null }, path.join("/tmp", `sf-never-${Date.now()}`))).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "skill-unavailable", message: expect.stringContaining("Could not get acme/nope from GitHub") });
    expect((err as Error).message).toContain("not found");
    expect((err as Error).message).toContain("public repository");
    expect((err as Error).message).toContain("dev has to be a branch or tag");
  });
});

describe("a repository with very many skills", () => {
  it("lists a hundred at most, so a repository cannot make the answer unbounded", async () => {
    const { ctx } = await setup();
    const many: CloneFn = async (_s, dest) => {
      for (let i = 0; i < 130; i++) {
        await mkdir(path.join(dest, "skills", `s${String(i).padStart(3, "0")}`), { recursive: true });
        await writeFile(path.join(dest, "skills", `s${String(i).padStart(3, "0")}`, "SKILL.md"), md(`s${String(i).padStart(3, "0")}`));
      }
    };
    const found = await discoverGithubSkills(ctx, GLOBAL, { owner: "acme", repo: "many", ref: null, path: null }, many);
    expect(found).toHaveLength(100);
    expect(found[0]?.name).toBe("s000");
  });
});
