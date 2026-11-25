import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FactoryHome,
  type InstallPlan,
  type SkillRow,
  type SkillScope,
  type SkillsContext,
  adoptSkill,
  deleteSkill,
  exportHome,
  getSkillDetail,
  importBundle,
  installSkill,
  inventory,
  parseSkillMd,
  planInstall,
  readLock,
  saveProject,
  saveSkillMd,
  setLocalPath,
  syncState,
  uninstallSkill,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const GLOBAL: SkillScope = { kind: "global" };
const WEB: SkillScope = { kind: "project", project: "acme-web" };

function skillMd(name: string, description = "Does a thing"): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
}

async function writeSkill(dir: string, name: string, extra: Record<string, string> = {}): Promise<string> {
  const root = path.join(dir, name);
  await mkdir(root, { recursive: true });
  const files = { "SKILL.md": skillMd(name), ...extra };
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}

async function setup() {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  const globalDir = path.join(base, "claude", "skills");
  await mkdir(globalDir, { recursive: true });
  const ctx: SkillsContext = { home, globalDir };
  return { base, home, globalDir, ctx };
}

async function withProject(base: string, home: FactoryHome) {
  const checkout = path.join(base, "code", "acme-web");
  await mkdir(checkout, { recursive: true });
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await setLocalPath(home, "acme-web", checkout);
  return { checkout, projectDir: path.join(checkout, ".claude", "skills") };
}

async function row(ctx: SkillsContext, scope: SkillScope, name: string): Promise<SkillRow> {
  const found = (await inventory(ctx)).rows.find((r) => r.name === name && JSON.stringify(r.scope) === JSON.stringify(scope));
  if (!found) throw new Error(`no row for ${name}`);
  return found;
}

/** Put a skill straight into the factory store, the way adopt would. */
async function storeSkill(ctx: SkillsContext, name: string, extra: Record<string, string> = {}, scope: SkillScope = GLOBAL) {
  const dir = scope.kind === "global" ? ctx.home.resolve("skills", "global") : ctx.home.resolve("skills", "projects", scope.project);
  return writeSkill(dir, name, extra);
}

describe("syncState", () => {
  it("relates the factory copy (S), the folder (T) and the last write (L)", () => {
    expect(syncState("s", null, null)).toBe("missing");
    expect(syncState("s", "s", null)).toBe("in-sync");
    expect(syncState("s", "s", "old")).toBe("in-sync");
    expect(syncState("s", "t", null)).toBe("foreign-copy");
    expect(syncState("s2", "s1", "s1")).toBe("outdated");
    expect(syncState("s1", "t", "s1")).toBe("drift");
    expect(syncState("s2", "t", "s1")).toBe("conflict");
  });
});

describe("SKILL.md frontmatter", () => {
  it("requires frontmatter, a name that matches the folder, and a description", () => {
    expect(parseSkillMd(skillMd("a"), "a").problems).toEqual([]);
    expect(parseSkillMd("# no frontmatter").problems[0]).toMatch(/frontmatter/);
    expect(parseSkillMd("---\nname: a\n---\n").problems).toEqual(["frontmatter is missing a description"]);
    expect(parseSkillMd("---\ndescription: d\n---\n").problems).toEqual(["frontmatter is missing a name"]);
    expect(parseSkillMd(skillMd("b"), "a").problems[0]).toMatch(/does not match the folder name/);
    expect(parseSkillMd("---\nname: [unclosed\n---\n").problems[0]).toMatch(/not valid YAML/);
    expect(parseSkillMd("---\nname: a\r\ndescription: d\r\n---\r\n").problems).toEqual([]);
    expect(parseSkillMd("---\nname: a\ndescription: |\n  multi\n  line\n---\n", "a").description).toBe("multi\nline");
  });
});

describe("inventory", () => {
  it("classifies what it finds and leaves everything but real skills alone", async () => {
    const { base, ctx, globalDir } = await setup();
    await writeSkill(globalDir, "plain");
    await writeSkill(path.join(base, "agents", "skills"), "linked");
    await symlink(path.join(base, "agents", "skills", "linked"), path.join(globalDir, "linked"));
    await writeSkill(globalDir, "no-mistakes");
    await mkdir(path.join(globalDir, "synced", "session-1"), { recursive: true });
    await symlink(path.join(base, "nowhere"), path.join(globalDir, "broken"));
    await writeFile(path.join(globalDir, "notes.txt"), "hi");
    await mkdir(path.join(globalDir, ".hidden"), { recursive: true });
    await mkdir(path.join(globalDir, "nameless"), { recursive: true });
    await writeSkill(globalDir, "bad-frontmatter", { "SKILL.md": "---\nname: bad-frontmatter\n---\n" });

    const rows = new Map((await inventory(ctx)).rows.map((r) => [r.name, r]));
    expect(rows.has(".hidden")).toBe(false);

    expect(rows.get("plain")).toMatchObject({ source: "unmanaged", valid: true, actions: ["adopt"], description: "Does a thing" });
    expect(rows.get("linked")).toMatchObject({
      source: "linked",
      linkTarget: await realpath(path.join(base, "agents", "skills", "linked")),
      actions: [],
    });
    expect(rows.get("broken")).toMatchObject({ source: "linked", linkTarget: null, note: "A broken link", actions: [] });
    expect(rows.get("no-mistakes")).toMatchObject({ source: "tool-managed", actions: [] });
    expect(rows.get("synced")).toMatchObject({ source: "app-managed", actions: [] });
    expect(rows.get("notes.txt")).toMatchObject({ source: "other", actions: [] });
    expect(rows.get("nameless")).toMatchObject({ source: "other", note: "Not a skill (no SKILL.md)", actions: [] });
    expect(rows.get("bad-frontmatter")).toMatchObject({
      source: "unmanaged",
      valid: false,
      problems: ["frontmatter is missing a description"],
      actions: [],
    });
  });

  it("reports the global scope plus one scope per registered project", async () => {
    const { base, home, ctx, globalDir } = await setup();
    const { projectDir } = await withProject(base, home);
    await saveProject(home, { name: "no-checkout", remote: "r" });
    await storeSkill(ctx, "alpha", {}, WEB);

    const inv = await inventory(ctx);
    expect(inv.scopes.map((s) => [s.scope, s.targetDir, s.note !== null])).toEqual([
      [GLOBAL, globalDir, false],
      [WEB, projectDir, false],
      [{ kind: "project", project: "no-checkout" }, null, true],
    ]);
    expect(inv.rows).toMatchObject([{ name: "alpha", scope: WEB, state: "missing" }]);
  });
});

describe("adopt", () => {
  it("copies a skill into the factory, tracks it, and leaves the folder untouched", async () => {
    const { ctx, home, globalDir } = await setup();
    const source = await writeSkill(globalDir, "lavish", { "assets/a.txt": "A", "scripts/run.sh": "#!/bin/sh\n" });
    await chmod(path.join(source, "scripts", "run.sh"), 0o755);

    const result = await adoptSkill(ctx, GLOBAL, "lavish");

    expect(await readFile(home.resolve("skills", "global", "lavish", "assets", "a.txt"), "utf8")).toBe("A");
    expect((await stat(home.resolve("skills", "global", "lavish", "scripts", "run.sh"))).mode & 0o111).not.toBe(0);
    expect((await readLock(home))["global/lavish"]?.sha256).toBe(result.sha256);
    expect(await readFile(path.join(source, "assets", "a.txt"), "utf8")).toBe("A");
    expect(await row(ctx, GLOBAL, "lavish")).toMatchObject({
      source: "factory",
      state: "in-sync",
      installed: true,
      actions: ["edit", "uninstall"],
    });
  });

  it("refuses what it must not take over", async () => {
    const { base, ctx, globalDir } = await setup();
    await writeSkill(path.join(base, "agents"), "linked");
    await symlink(path.join(base, "agents", "linked"), path.join(globalDir, "linked"));
    await writeSkill(globalDir, "no-mistakes");
    await writeSkill(globalDir, "has-link", {});
    await symlink(path.join(base, "agents"), path.join(globalDir, "has-link", "escape"));
    await writeSkill(globalDir, "invalid", { "SKILL.md": "# nothing" });
    await writeSkill(globalDir, "leaky", { "notes.md": `token ghp_${"a1B2c3D4e5".repeat(4)}\n` });
    await writeSkill(globalDir, "dupe");
    await writeFile(path.join(globalDir, "file.txt"), "x");

    await expect(adoptSkill(ctx, GLOBAL, "linked")).rejects.toMatchObject({ code: "skill-blocked" });
    await expect(adoptSkill(ctx, GLOBAL, "no-mistakes")).rejects.toMatchObject({ code: "skill-blocked" });
    await expect(adoptSkill(ctx, GLOBAL, "synced")).rejects.toMatchObject({ code: "skill-blocked" });
    await expect(adoptSkill(ctx, GLOBAL, "has-link")).rejects.toMatchObject({ code: "skill-unsafe" });
    await expect(adoptSkill(ctx, GLOBAL, "invalid")).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(adoptSkill(ctx, GLOBAL, "file.txt")).rejects.toMatchObject({ code: "skill-blocked" });
    await expect(adoptSkill(ctx, GLOBAL, "absent")).rejects.toMatchObject({ code: "skill-not-found" });
    await expect(adoptSkill(ctx, GLOBAL, "../escape")).rejects.toMatchObject({ code: "invalid-name" });
    const secret = await adoptSkill(ctx, GLOBAL, "leaky").catch((e: Error) => e);
    expect(secret).toMatchObject({ code: "skill-invalid" });
    expect((secret as Error).message).toContain("notes.md:1 (github-token)");
    expect((secret as Error).message).not.toContain("ghp_");

    await adoptSkill(ctx, GLOBAL, "dupe");
    await expect(adoptSkill(ctx, GLOBAL, "dupe")).rejects.toMatchObject({ code: "skill-exists" });
    // Nothing partial is left behind in the store.
    expect(await readdir(ctx.home.resolve("skills", "global"))).toEqual(["dupe"]);
  });
});

describe("install", () => {
  it("creates, then reports in-sync; a later factory edit makes it outdated and update applies it", async () => {
    const { ctx, globalDir } = await setup();
    await storeSkill(ctx, "alpha", { "ref/a.md": "one" });

    expect(await planInstall(ctx, GLOBAL, "alpha")).toMatchObject({ action: "create", state: "missing" });
    expect(await installSkill(ctx, GLOBAL, "alpha")).toMatchObject({ written: true });
    expect(await readFile(path.join(globalDir, "alpha", "ref", "a.md"), "utf8")).toBe("one");
    expect(await row(ctx, GLOBAL, "alpha")).toMatchObject({ state: "in-sync", installed: true });
    expect(await installSkill(ctx, GLOBAL, "alpha")).toMatchObject({ written: false, plan: { action: "noop" } });

    await writeFile(path.join(ctx.home.resolve("skills", "global", "alpha", "ref", "a.md")), "two");
    expect(await row(ctx, GLOBAL, "alpha")).toMatchObject({ state: "outdated", actions: ["edit", "install", "uninstall"] });
    const plan = await planInstall(ctx, GLOBAL, "alpha");
    expect(plan).toMatchObject({ action: "update", changes: [{ path: "ref/a.md", change: "change" }] });
    await installSkill(ctx, GLOBAL, "alpha");
    expect(await readFile(path.join(globalDir, "alpha", "ref", "a.md"), "utf8")).toBe("two");
    expect((await row(ctx, GLOBAL, "alpha")).state).toBe("in-sync");
    // No temporary folders are left in the skill folder.
    expect(await readdir(globalDir)).toEqual(["alpha"]);
  });

  it("only replaces an outside edit after an explicit overwrite, and shows what it would change", async () => {
    const { ctx, globalDir } = await setup();
    await storeSkill(ctx, "alpha", { "a.md": "original" });
    await installSkill(ctx, GLOBAL, "alpha");

    await writeFile(path.join(globalDir, "alpha", "a.md"), "edited outside");
    await writeFile(path.join(globalDir, "alpha", "extra.md"), "added outside");
    expect(await row(ctx, GLOBAL, "alpha")).toMatchObject({ state: "drift", actions: ["edit", "overwrite", "uninstall"] });

    const plan = (await planInstall(ctx, GLOBAL, "alpha")) as InstallPlan;
    expect(plan.action).toBe("overwrite");
    expect(plan.reason).toMatch(/edited outside the factory/);
    expect(plan.changes).toEqual([
      { path: "a.md", change: "change" },
      { path: "extra.md", change: "remove" },
    ]);
    await expect(installSkill(ctx, GLOBAL, "alpha")).rejects.toMatchObject({ code: "skill-conflict" });
    expect(await readFile(path.join(globalDir, "alpha", "a.md"), "utf8")).toBe("edited outside");

    await installSkill(ctx, GLOBAL, "alpha", { overwrite: true });
    expect(await readFile(path.join(globalDir, "alpha", "a.md"), "utf8")).toBe("original");
    await expect(stat(path.join(globalDir, "alpha", "extra.md"))).rejects.toThrow();
    expect((await row(ctx, GLOBAL, "alpha")).state).toBe("in-sync");
    expect(await readdir(globalDir)).toEqual(["alpha"]);
  });

  it("detects a conflict when both sides changed and a foreign copy it did not write", async () => {
    const { ctx, globalDir } = await setup();
    await storeSkill(ctx, "alpha", { "a.md": "v1" });
    await installSkill(ctx, GLOBAL, "alpha");
    await writeFile(path.join(ctx.home.resolve("skills", "global", "alpha", "a.md")), "v2 in factory");
    await writeFile(path.join(globalDir, "alpha", "a.md"), "v2 outside");
    expect((await row(ctx, GLOBAL, "alpha")).state).toBe("conflict");

    await storeSkill(ctx, "beta", { "a.md": "factory" });
    await writeSkill(globalDir, "beta", { "a.md": "someone else's" });
    expect(await row(ctx, GLOBAL, "beta")).toMatchObject({ state: "foreign-copy", installed: false });
    expect((await planInstall(ctx, GLOBAL, "beta")).action).toBe("overwrite");
    await expect(installSkill(ctx, GLOBAL, "beta")).rejects.toMatchObject({ code: "skill-conflict" });
    await expect(uninstallSkill(ctx, GLOBAL, "beta")).rejects.toMatchObject({ code: "skill-blocked" });
  });

  it("never writes through a symlink in the skill folder", async () => {
    const { base, ctx, globalDir } = await setup();
    const external = await writeSkill(path.join(base, "agents", "skills"), "alpha", { "a.md": "managed elsewhere" });
    await symlink(external, path.join(globalDir, "alpha"));
    await storeSkill(ctx, "alpha", { "a.md": "factory" });

    expect(await row(ctx, GLOBAL, "alpha")).toMatchObject({ state: "blocked", linkTarget: await realpath(external) });
    await expect(installSkill(ctx, GLOBAL, "alpha", { overwrite: true })).rejects.toMatchObject({ code: "skill-blocked" });
    await expect(uninstallSkill(ctx, GLOBAL, "alpha", { force: true })).rejects.toMatchObject({ code: "skill-blocked" });

    expect((await lstat(path.join(globalDir, "alpha"))).isSymbolicLink()).toBe(true);
    expect(await readFile(path.join(external, "a.md"), "utf8")).toBe("managed elsewhere");
  });

  it("keeps the executable bit and treats a permission change as a change", async () => {
    const { ctx, globalDir } = await setup();
    const store = await storeSkill(ctx, "alpha", { "scripts/run.sh": "#!/bin/sh\n" });
    await chmod(path.join(store, "scripts", "run.sh"), 0o755);
    await installSkill(ctx, GLOBAL, "alpha");
    expect((await stat(path.join(globalDir, "alpha", "scripts", "run.sh"))).mode & 0o111).not.toBe(0);
    expect((await row(ctx, GLOBAL, "alpha")).state).toBe("in-sync");

    await chmod(path.join(globalDir, "alpha", "scripts", "run.sh"), 0o644);
    expect((await row(ctx, GLOBAL, "alpha")).state).toBe("drift");
  });

  it("refuses an invalid store skill and an invalid name", async () => {
    const { ctx } = await setup();
    await storeSkill(ctx, "alpha", { "SKILL.md": "# nothing" });
    await expect(installSkill(ctx, GLOBAL, "alpha")).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(installSkill(ctx, GLOBAL, "absent")).rejects.toMatchObject({ code: "skill-not-found" });
    await expect(installSkill(ctx, GLOBAL, "../x")).rejects.toMatchObject({ code: "invalid-name" });
    expect(await row(ctx, GLOBAL, "alpha")).toMatchObject({ valid: false, actions: ["edit", "delete"] });
  });

  it("does not lose lock entries when installs run in parallel", async () => {
    const { ctx } = await setup();
    const names = ["a1", "a2", "a3", "a4", "a5", "a6"];
    for (const n of names) await storeSkill(ctx, n);
    await Promise.all(names.map((n) => installSkill(ctx, GLOBAL, n)));
    expect(Object.keys(await readLock(ctx.home)).sort()).toEqual(names.map((n) => `global/${n}`));
  });

  it("leaves the existing install untouched when a copy fails", async () => {
    const { ctx, globalDir } = await setup();
    await storeSkill(ctx, "alpha", { "a.md": "v1" });
    await installSkill(ctx, GLOBAL, "alpha");
    await writeFile(ctx.home.resolve("skills", "global", "alpha", "a.md"), "v2");
    await chmod(ctx.home.resolve("skills", "global", "alpha", "a.md"), 0o000);
    try {
      await expect(installSkill(ctx, GLOBAL, "alpha")).rejects.toThrow();
    } finally {
      await chmod(ctx.home.resolve("skills", "global", "alpha", "a.md"), 0o644);
    }
    expect(await readFile(path.join(globalDir, "alpha", "a.md"), "utf8")).toBe("v1");
    expect(await readdir(globalDir)).toEqual(["alpha"]);
  });
});

describe("project scope", () => {
  it("installs into <checkout>/.claude/skills", async () => {
    const { base, home, ctx } = await setup();
    const { projectDir } = await withProject(base, home);
    await storeSkill(ctx, "release-notes", { "t.md": "x" }, WEB);

    await installSkill(ctx, WEB, "release-notes");
    expect(await readFile(path.join(projectDir, "release-notes", "t.md"), "utf8")).toBe("x");
    expect((await readLock(home))["project:acme-web/release-notes"]).toBeDefined();
    expect(await row(ctx, WEB, "release-notes")).toMatchObject({ state: "in-sync" });
  });

  it("is blocked without a checkout, with a missing checkout, or for an unknown project", async () => {
    const { base, home, ctx } = await setup();
    await saveProject(home, { name: "acme-web", remote: "r" });
    await storeSkill(ctx, "alpha", {}, WEB);
    expect(await row(ctx, WEB, "alpha")).toMatchObject({ state: "no-target", actions: ["edit", "delete"] });
    expect(await planInstall(ctx, WEB, "alpha")).toMatchObject({ action: "blocked", state: "no-target" });

    await setLocalPath(home, "acme-web", path.join(base, "gone"));
    expect(await planInstall(ctx, WEB, "alpha")).toMatchObject({ action: "blocked", reason: expect.stringMatching(/does not exist/) });
    await expect(installSkill(ctx, WEB, "alpha")).rejects.toMatchObject({ code: "skill-blocked" });

    await expect(installSkill(ctx, { kind: "project", project: "nope" }, "alpha")).rejects.toMatchObject({ code: "project-invalid" });
  });

  it("keeps global and project skills of the same name separate", async () => {
    const { base, home, ctx, globalDir } = await setup();
    const { projectDir } = await withProject(base, home);
    await storeSkill(ctx, "shared", { "a.md": "global" });
    await storeSkill(ctx, "shared", { "a.md": "project" }, WEB);
    await installSkill(ctx, GLOBAL, "shared");
    await installSkill(ctx, WEB, "shared");
    expect(await readFile(path.join(globalDir, "shared", "a.md"), "utf8")).toBe("global");
    expect(await readFile(path.join(projectDir, "shared", "a.md"), "utf8")).toBe("project");
  });
});

describe("uninstall and delete", () => {
  it("removes only the installed copy, needs force for outside edits, and blocks delete while installed", async () => {
    const { ctx, home, globalDir } = await setup();
    await storeSkill(ctx, "alpha", { "a.md": "v1" });
    await installSkill(ctx, GLOBAL, "alpha");

    await expect(deleteSkill(ctx, GLOBAL, "alpha")).rejects.toMatchObject({ code: "skill-conflict" });

    await writeFile(path.join(globalDir, "alpha", "a.md"), "edited");
    await expect(uninstallSkill(ctx, GLOBAL, "alpha")).rejects.toMatchObject({ code: "skill-conflict" });
    expect(await readFile(path.join(globalDir, "alpha", "a.md"), "utf8")).toBe("edited");

    expect(await uninstallSkill(ctx, GLOBAL, "alpha", { force: true })).toEqual({ removed: true });
    await expect(stat(path.join(globalDir, "alpha"))).rejects.toThrow();
    expect(await readLock(home)).toEqual({});
    expect((await row(ctx, GLOBAL, "alpha")).state).toBe("missing");

    await deleteSkill(ctx, GLOBAL, "alpha");
    await expect(stat(home.resolve("skills", "global", "alpha"))).rejects.toThrow();
    await expect(deleteSkill(ctx, GLOBAL, "alpha")).rejects.toMatchObject({ code: "skill-not-found" });
  });

  it("uninstall is a no-op when the folder is already gone and clears the record", async () => {
    const { ctx, home, globalDir } = await setup();
    await storeSkill(ctx, "alpha");
    await installSkill(ctx, GLOBAL, "alpha");
    await rm(path.join(globalDir, "alpha"), { recursive: true });
    expect(await uninstallSkill(ctx, GLOBAL, "alpha")).toEqual({ removed: false });
    expect(await readLock(home)).toEqual({});
  });
});

describe("saveSkillMd and detail", () => {
  it("validates before saving and turns an installed skill outdated", async () => {
    const { ctx, home } = await setup();
    await storeSkill(ctx, "alpha");
    await installSkill(ctx, GLOBAL, "alpha");

    await expect(saveSkillMd(ctx, GLOBAL, "alpha", "# no frontmatter")).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(saveSkillMd(ctx, GLOBAL, "alpha", skillMd("other"))).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(saveSkillMd(ctx, GLOBAL, "alpha", `${skillMd("alpha")}${"x".repeat(300_000)}`)).rejects.toMatchObject({
      code: "skill-invalid",
    });
    await expect(saveSkillMd(ctx, GLOBAL, "missing", skillMd("missing"))).rejects.toMatchObject({ code: "skill-not-found" });
    expect(await readFile(home.resolve("skills", "global", "alpha", "SKILL.md"), "utf8")).toBe(skillMd("alpha"));

    const next = skillMd("alpha", "A better description");
    await saveSkillMd(ctx, GLOBAL, "alpha", next);
    expect(await readFile(home.resolve("skills", "global", "alpha", "SKILL.md"), "utf8")).toBe(next);
    expect(await row(ctx, GLOBAL, "alpha")).toMatchObject({ state: "outdated", description: "A better description" });
  });

  it("returns SKILL.md, files and a unified diff of what installing would change", async () => {
    const { ctx, globalDir } = await setup();
    await storeSkill(ctx, "alpha", { "a.md": "line one\nline two\n", "bin.dat": "x" });
    await installSkill(ctx, GLOBAL, "alpha");
    await writeFile(path.join(globalDir, "alpha", "a.md"), "line one\nline TWO\n");
    await writeFile(path.join(globalDir, "alpha", "bin.dat"), Buffer.from([0, 1, 2]));

    const detail = await getSkillDetail(ctx, GLOBAL, "alpha");
    expect(detail.skillMd).toBe(skillMd("alpha"));
    expect(detail.files.map((f) => f.path)).toEqual(["SKILL.md", "a.md", "bin.dat"]);
    expect(detail.plan).toMatchObject({ action: "overwrite", state: "drift" });
    const a = detail.diffs.find((d) => d.path === "a.md");
    expect(a?.patch).toContain("-line TWO");
    expect(a?.patch).toContain("+line two");
    expect(detail.diffs.find((d) => d.path === "bin.dat")?.patch).toBeNull();
  });

  it("shows a read-only view of skills the factory does not own", async () => {
    const { base, ctx, globalDir } = await setup();
    await writeSkill(globalDir, "plain", { "a.md": "A" });
    await writeSkill(path.join(base, "agents"), "linked");
    await symlink(path.join(base, "agents", "linked"), path.join(globalDir, "linked"));

    const plain = await getSkillDetail(ctx, GLOBAL, "plain");
    expect(plain).toMatchObject({ plan: null, diffs: [] });
    expect(plain.files.map((f) => f.path)).toEqual(["SKILL.md", "a.md"]);
    expect(plain.skillMd).toContain("name: plain");
    expect((await getSkillDetail(ctx, GLOBAL, "linked")).skillMd).toContain("name: linked");
    await expect(getSkillDetail(ctx, GLOBAL, "absent")).rejects.toMatchObject({ code: "skill-not-found" });
  });

  it("shows an empty detail, not an error, for a stray regular file in the skills folder", async () => {
    const { ctx, globalDir } = await setup();
    // People keep notes next to their skills, for example ~/.claude/skills/README.md.
    await writeFile(path.join(globalDir, "README.md"), "just a note, not a skill\n");

    const detail = await getSkillDetail(ctx, GLOBAL, "README.md");
    expect(detail.row.name).toBe("README.md");
    expect(detail.files).toEqual([]);
    expect(detail.skillMd).toBeNull();
    expect(detail).toMatchObject({ plan: null, diffs: [] });
  });
});

describe("export and import", () => {
  it("carries the factory's skills but not this machine's install records", async () => {
    const { base, ctx, home } = await setup();
    await storeSkill(ctx, "alpha", { "a.md": "A" });
    await installSkill(ctx, GLOBAL, "alpha");

    const bundle = path.join(base, "bundle.tar.gz");
    const exported = await exportHome(home, { out: bundle });
    expect(exported.manifest.files.map((f) => f.path)).toContain("skills/global/alpha/SKILL.md");
    expect(exported.manifest.files.some((f) => f.path.includes("skills-lock"))).toBe(false);

    const imported = await importBundle(bundle, { target: path.join(base, "other", "home") });
    const otherGlobal = path.join(base, "other", "claude", "skills");
    const otherCtx: SkillsContext = { home: imported.home, globalDir: otherGlobal };
    expect(await row(otherCtx, GLOBAL, "alpha")).toMatchObject({ state: "missing", installed: false, actions: ["edit", "install", "delete"] });

    await installSkill(otherCtx, GLOBAL, "alpha");
    expect(await readFile(path.join(otherGlobal, "alpha", "a.md"), "utf8")).toBe("A");
  });
});
