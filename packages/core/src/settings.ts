import { readFile } from "node:fs/promises";
import { parse, stringify } from "yaml";
import { atomicWrite } from "./fsx";
import type { FactoryHome } from "./home";
import { type MissionsSettings, type Settings, SettingsSchema } from "./schemas";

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
