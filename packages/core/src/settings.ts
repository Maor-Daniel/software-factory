import { readFile } from "node:fs/promises";
import { parse, stringify } from "yaml";
import { FactoryError } from "./errors";
import { atomicWrite } from "./fsx";
import type { FactoryHome } from "./home";
import { type MissionsSettings, type SearchSettings, type Settings, SettingsSchema } from "./schemas";

const FILE = ["config", "settings.yaml"] as const;

/** Read config/settings.yaml, falling back to defaults when the file is absent. */
export async function readSettings(home: FactoryHome): Promise<Settings> {
  try {
    return SettingsSchema.parse(parse(await readFile(home.resolve(...FILE), "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return SettingsSchema.parse({});
    throw err;
  }
}

/** Change mission settings and write the file back. Other settings are kept as they are. */
export async function updateMissionsSettings(home: FactoryHome, patch: Partial<MissionsSettings>): Promise<Settings> {
  const current = await readSettings(home);
  const next = SettingsSchema.parse({ ...current, missions: { ...current.missions, ...patch } });
  await atomicWrite(home.resolve(...FILE), stringify(next));
  return next;
}

/**
 * What a settings screen may change. Everything here is either harmless or makes the factory safer:
 * the port, a switch back to Claude Code's own permission prompts, and turning real workers off again.
 * Turning real workers on, or skipping permission prompts, goes through the acknowledgement that explains the risk,
 * and the harness is only ever set by editing the file.
 */
export interface SettingsPatch {
  port?: number;
  missions?: { permission_mode?: "auto"; real_workers_confirmed?: false; supervision?: "factory" };
  search?: Partial<SearchSettings>;
}

export async function updateSettings(home: FactoryHome, patch: SettingsPatch): Promise<Settings> {
  const loose = patch.missions as { permission_mode?: string; real_workers_confirmed?: boolean; supervision?: string } | undefined;
  if (loose?.real_workers_confirmed === true || (loose?.permission_mode !== undefined && loose.permission_mode !== "auto")) {
    throw new FactoryError("missions-not-confirmed", "Real workers, and skipping permission prompts, are turned on by acknowledging the warning on the Pipeline page");
  }
  if (loose?.supervision !== undefined && loose.supervision !== "factory") {
    throw new FactoryError("missions-not-confirmed", "The first mate runs an AI with shell access, so it is turned on by acknowledging the warning, not from the settings");
  }
  const current = await readSettings(home);
  const next = SettingsSchema.parse({
    ...current,
    ...(patch.port !== undefined ? { port: patch.port } : {}),
    missions: { ...current.missions, ...(patch.missions ?? {}) },
    search: { ...current.search, ...(patch.search ?? {}) },
  });
  await atomicWrite(home.resolve(...FILE), stringify(next));
  return next;
}
