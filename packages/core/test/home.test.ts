import { readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { FactoryError, FactoryHome, SCHEMA_VERSION, SettingsSchema, StagesConfigSchema } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

describe("FactoryHome", () => {
  it("init creates the layout, manifest and default config", async () => {
    const root = path.join(await tempDir(), "home");
    const home = await FactoryHome.init(root);

    expect(home.manifest.schema_version).toBe(SCHEMA_VERSION);
    for (const dir of ["skills/global", "projects", "references/files", "ledger", ".cache", ".local", ".secret"]) {
      expect((await stat(path.join(root, dir))).isDirectory()).toBe(true);
    }
    const settings = SettingsSchema.parse(parse(await readFile(home.resolve("config", "settings.yaml"), "utf8")));
    expect(settings.agents).toEqual(["claude"]);

    const stages = StagesConfigSchema.parse(parse(await readFile(home.resolve("config", "stages.yaml"), "utf8")));
    expect(stages.stages.map((s) => s.id)).toEqual(["brief", "plan", "build", "gate", "pr_ci", "merge"]);
    // Default gates: approve entering Build (the plan) and entering Merge.
    expect(stages.stages.filter((s) => s.approval_to_enter === "manual").map((s) => s.id)).toEqual(["build", "merge"]);
  });

  it("init refuses to overwrite an existing home", async () => {
    const root = path.join(await tempDir(), "home");
    await FactoryHome.init(root);
    await expect(FactoryHome.init(root)).rejects.toMatchObject({ code: "home-exists" });
  });

  it("open reads the manifest back and rejects a missing home", async () => {
    const root = path.join(await tempDir(), "home");
    const created = await FactoryHome.init(root);
    const opened = await FactoryHome.open(root);
    expect(opened.manifest.id).toBe(created.manifest.id);
    await expect(FactoryHome.open(path.join(root, "nope"))).rejects.toMatchObject({ code: "home-missing" });
  });

  it("open refuses a home written by a newer schema", async () => {
    const root = path.join(await tempDir(), "home");
    const home = await FactoryHome.init(root);
    await writeFile(
      home.resolve("factory.json"),
      JSON.stringify({ ...home.manifest, schema_version: SCHEMA_VERSION + 1 }),
    );
    await expect(FactoryHome.open(root)).rejects.toMatchObject({ code: "schema-too-new" });
  });

  it("open recreates machine-local directories that a bundle never carries", async () => {
    const root = path.join(await tempDir(), "home");
    await FactoryHome.init(root);
    await rm(path.join(root, ".local"), { recursive: true });
    await FactoryHome.open(root);
    expect((await stat(path.join(root, ".local"))).isDirectory()).toBe(true);
  });

  it("resolve stays inside the home", async () => {
    const root = path.join(await tempDir(), "home");
    const home = await FactoryHome.init(root);
    expect(home.resolve("projects", "a")).toBe(path.join(root, "projects", "a"));
    expect(() => home.resolve("..", "outside")).toThrow(FactoryError);
    expect(() => home.resolve("projects", "../../outside")).toThrow(/escapes/);
    expect(() => home.resolve("/etc/passwd")).toThrow(/escapes/);
  });
});
