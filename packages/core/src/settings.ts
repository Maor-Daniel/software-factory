import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import type { FactoryHome } from "./home";
import { type Settings, SettingsSchema } from "./schemas";

/** Read config/settings.yaml, falling back to defaults when the file is absent. */
export async function readSettings(home: FactoryHome): Promise<Settings> {
  try {
    return SettingsSchema.parse(parse(await readFile(home.resolve("config", "settings.yaml"), "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return SettingsSchema.parse({});
    throw err;
  }
}
