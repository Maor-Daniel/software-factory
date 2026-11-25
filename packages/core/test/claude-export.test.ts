import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ExportBlockedError,
  FactoryHome,
  accountInventory,
  adoptAccountItem,
  exportHome,
  importBundle,
  installAccountItem,
  pluginsView,
  pullAccountItem,
  recordPlugins,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const AGENT = "---\nname: reviewer\ndescription: Reviews diffs\n---\nBe strict.\n";

async function accountOn(base: string, name: string, files: Record<string, string>) {
  const configDir = path.join(base, name);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(configDir, ...rel.split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return configDir;
}

describe("carrying the Claude account in an export", () => {
  it("moves CLAUDE.md, agents, commands and the plugin record to another machine, where they start as not installed", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const oldAccount = await accountOn(base, "old-claude", {
      "CLAUDE.md": "# My global rules\n",
      "agents/reviewer.md": AGENT,
      "commands/frontend/test.md": "Run the UI tests.\n",
      "plugins/installed_plugins.json": JSON.stringify({ plugins: { "lint-kit@m": [{ version: "1.0.0", installPath: "/Users/old/place" }] } }),
      // Things that must never travel.
      "settings.json": '{"env":{"ANTHROPIC_API_KEY":"sk-ant-api03-must-not-travel-xxxxxxxx"}}',
      ".credentials.json": '{"token":"must-not-travel"}',
    });
    const oldCtx = { home, configDir: oldAccount };
    for (const id of ["claude-md", "agent:reviewer", "command:frontend/test"]) await adoptAccountItem(oldCtx, id);
    await recordPlugins(oldCtx);

    const bundle = path.join(base, "factory.tar.gz");
    const exported = await exportHome(home, { out: bundle });

    const listed = exported.manifest.files.map((f) => f.path);
    expect(listed.filter((p) => p.startsWith("claude/")).sort()).toEqual([
      "claude/CLAUDE.md",
      "claude/agents/reviewer.md",
      "claude/commands/frontend/test.md",
      "claude/plugins.json",
    ]);
    expect(listed.some((p) => p.includes(".credentials") || p.includes("settings.json") || p.includes("backups"))).toBe(false);

    // The new machine has an account of its own, with a different CLAUDE.md and none of the rest.
    const target = path.join(base, "new-home");
    await importBundle(bundle, { target });
    const imported = await FactoryHome.open(target);
    const newAccount = await accountOn(base, "new-claude", { "CLAUDE.md": "# The new machine's own rules\n", "plugins/installed_plugins.json": "{}" });
    const ctx = { home: imported, configDir: newAccount };

    const rows = Object.fromEntries((await accountInventory(ctx)).rows.map((r) => [r.id, [r.state, r.installed]]));
    expect(rows).toEqual({
      "claude-md": ["foreign-copy", false], // a different file is already there, and the factory did not write it
      "agent:reviewer": ["missing", false],
      "command:frontend/test": ["missing", false],
    });
    expect((await pluginsView(ctx)).missing_here.map((p) => p.id)).toEqual(["lint-kit@m"]);

    // The agent installs freely. The CLAUDE.md that is already there is only replaced when asked, and a copy is kept.
    await installAccountItem(ctx, "agent:reviewer");
    await installAccountItem(ctx, "command:frontend/test");
    expect(await readFile(path.join(newAccount, "agents", "reviewer.md"), "utf8")).toBe(AGENT);
    await expect(installAccountItem(ctx, "claude-md")).rejects.toMatchObject({ code: "account-conflict" });
    const res = await installAccountItem(ctx, "claude-md", { overwrite: true });
    expect(await readFile(res.backup as string, "utf8")).toBe("# The new machine's own rules\n");
    expect(await readFile(path.join(newAccount, "CLAUDE.md"), "utf8")).toBe("# My global rules\n");

    // Or the new machine's own file is taken in, the other way round.
    await writeFile(path.join(newAccount, "CLAUDE.md"), "# Edited on the new machine\n");
    await pullAccountItem(ctx, "claude-md");
    expect(await readFile(imported.resolve("claude", "CLAUDE.md"), "utf8")).toBe("# Edited on the new machine\n");
  });

  it("does not export a factory copy that has a secret in it, so a hand-made file cannot slip one out", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    await mkdir(home.resolve("claude"), { recursive: true });
    await writeFile(home.resolve("claude", "CLAUDE.md"), `# rules\nexport GITHUB_TOKEN=${"ghp_"}${"B".repeat(36)}\n`);
    await expect(exportHome(home, { out: path.join(base, "factory.tar.gz") })).rejects.toBeInstanceOf(ExportBlockedError);
  });

  it("keeps the backups it makes on this machine, out of the export", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const configDir = await accountOn(base, "claude", { "CLAUDE.md": "# one\n" });
    const ctx = { home, configDir };
    await adoptAccountItem(ctx, "claude-md");
    await writeFile(path.join(configDir, "CLAUDE.md"), "# the account's own edit\n");
    await writeFile(home.resolve("claude", "CLAUDE.md"), "# the factory's edit\n");
    const res = await installAccountItem(ctx, "claude-md", { overwrite: true });
    expect(res.backup).toContain(`${path.sep}.local${path.sep}backups${path.sep}`);

    const bundle = path.join(base, "factory.tar.gz");
    const exported = await exportHome(home, { out: bundle });
    const listed = exported.manifest.files.map((f) => f.path);
    expect(listed).toContain("claude/CLAUDE.md");
    expect(listed.some((p) => p.includes("backups"))).toBe(false);
  });
});
