import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { FactoryHome, readSettings, updateMissionsSettings, updateSettings } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

async function newHome(): Promise<FactoryHome> {
  return FactoryHome.init(path.join(await tempDir(), "home"));
}

describe("updateSettings", () => {
  it("changes the port and keeps everything else, including a harness only the file can set", async () => {
    const home = await newHome();
    await writeFile(home.resolve("config", "settings.yaml"), "port: 4400\nagents: [claude]\nmissions:\n  harness: my-stand-in --flag\n  real_workers_confirmed: false\n  permission_mode: auto\n");
    const next = await updateSettings(home, { port: 4555 });
    expect(next.port).toBe(4555);
    expect(next.missions.harness).toBe("my-stand-in --flag");
    expect(parse(await readFile(home.resolve("config", "settings.yaml"), "utf8"))).toMatchObject({ port: 4555, missions: { harness: "my-stand-in --flag" } });
    expect((await readSettings(home)).port).toBe(4555);
  });

  it("has a skill generator model that defaults to sonnet, keeps one the file sets, and refuses one that is not a model name", async () => {
    const home = await newHome();
    expect((await readSettings(home)).skills.generator_model).toBe("sonnet");
    await writeFile(home.resolve("config", "settings.yaml"), "skills:\n  generator_model: haiku\n");
    expect((await readSettings(home)).skills.generator_model).toBe("haiku");
    expect((await updateSettings(home, { port: 4555 })).skills.generator_model).toBe("haiku");
    await writeFile(home.resolve("config", "settings.yaml"), "skills:\n  generator_model: --evil flag\n");
    await expect(readSettings(home)).rejects.toThrow();
  });

  it("validates the port", async () => {
    const home = await newHome();
    for (const port of [80, 1023, 65536, 4400.5, Number.NaN]) await expect(updateSettings(home, { port })).rejects.toThrow();
    expect((await readSettings(home)).port).toBe(4400);
  });

  it("turns real workers off and goes back to Claude Code's own prompts, which only make things safer", async () => {
    const home = await newHome();
    await updateMissionsSettings(home, { real_workers_confirmed: true, permission_mode: "skip-permissions" });
    const next = await updateSettings(home, { missions: { real_workers_confirmed: false, permission_mode: "auto" } });
    expect(next.missions).toMatchObject({ real_workers_confirmed: false, permission_mode: "auto" });
  });

  it("has the factory supervise by default, can go back to that from anywhere, and never turns the first mate on over the settings", async () => {
    const home = await newHome();
    expect((await readSettings(home)).missions.supervision).toBe("factory");

    await updateMissionsSettings(home, { supervision: "first-mate" }); // the acknowledged path, not the settings screen
    expect((await readSettings(home)).missions.supervision).toBe("first-mate");
    const back = await updateSettings(home, { missions: { supervision: "factory" } });
    expect(back.missions.supervision).toBe("factory");

    for (const supervision of ["first-mate", "anything else", ""]) {
      await expect(updateSettings(home, { missions: { supervision } } as never)).rejects.toMatchObject({ code: "missions-not-confirmed" });
    }
    expect((await readSettings(home)).missions.supervision).toBe("factory");
    // Another change leaves the choice as it was.
    await updateMissionsSettings(home, { supervision: "first-mate" });
    expect((await updateSettings(home, { port: 4555 })).missions.supervision).toBe("first-mate");
  });

  it("does not turn real workers on, or skip permission prompts, whatever the caller types", async () => {
    const home = await newHome();
    for (const missions of [{ real_workers_confirmed: true }, { permission_mode: "skip-permissions" }, { real_workers_confirmed: true, permission_mode: "auto" }]) {
      await expect(updateSettings(home, { missions } as never)).rejects.toMatchObject({ code: "missions-not-confirmed" });
    }
    const after = await readSettings(home);
    expect(after.missions).toMatchObject({ real_workers_confirmed: false, permission_mode: "auto" });
  });
});
