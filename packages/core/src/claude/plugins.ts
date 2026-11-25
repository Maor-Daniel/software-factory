import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { atomicWrite } from "../fsx";
import type { AccountContext } from "./paths";

/**
 * Plugins are read from the two places Claude Code records them: `plugins/installed_plugins.json`, and the `enabledPlugins` map in settings.
 * Both are read tolerantly, because their shapes differ between versions. Plugin code is never copied: it belongs to its marketplace.
 */
export interface PluginRow {
  /** `name@marketplace`, or just the name. */
  id: string;
  name: string;
  marketplace: string | null;
  version: string | null;
  /** From settings. Null when settings say nothing about it. */
  enabled: boolean | null;
  /** Claude Code has it installed on this machine. */
  installed: boolean;
  /** Names of the skills it brings, when its folder can be read. */
  skills: string[];
}

function split(id: string): { name: string; marketplace: string | null } {
  const at = id.lastIndexOf("@");
  return at > 0 ? { name: id.slice(0, at), marketplace: id.slice(at + 1) || null } : { name: id, marketplace: null };
}

async function readJson(file: string): Promise<unknown> {
  try {
    const text = await readFile(file, "utf8");
    return text.length > 2 * 1024 * 1024 ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

const Install = z.object({ version: z.string().nullish(), installPath: z.string().nullish() }).passthrough();

async function skillsOf(configDir: string, installPath: string | null | undefined): Promise<string[]> {
  if (!installPath || !path.isAbsolute(installPath)) return [];
  try {
    // Only folders inside this account's plugin folder are looked at, however the record names them.
    const real = await realpath(installPath);
    const allowed = await realpath(path.join(configDir, "plugins")).catch(() => null);
    if (!allowed || !real.startsWith(`${allowed}${path.sep}`)) return [];
    const entries = await readdir(path.join(real, "skills"), { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort().slice(0, 100);
  } catch {
    return [];
  }
}

export async function readPlugins(configDir: string): Promise<PluginRow[]> {
  const rows = new Map<string, PluginRow>();
  const row = (id: string): PluginRow => {
    let r = rows.get(id);
    if (!r) {
      r = { id, ...split(id), version: null, enabled: null, installed: false, skills: [] };
      rows.set(id, r);
    }
    return r;
  };

  const installed = await readJson(path.join(configDir, "plugins", "installed_plugins.json"));
  const plugins = installed && typeof installed === "object" ? (installed as { plugins?: unknown }).plugins : null;
  if (plugins && typeof plugins === "object" && !Array.isArray(plugins)) {
    for (const [id, value] of Object.entries(plugins as Record<string, unknown>)) {
      // A list of installs (one per scope) in newer versions, a single object in older ones.
      const first = Array.isArray(value) ? value[0] : value;
      const parsed = Install.safeParse(first);
      const r = row(id);
      r.installed = true;
      if (parsed.success) {
        r.version = parsed.data.version ?? null;
        r.skills = await skillsOf(configDir, parsed.data.installPath);
      }
    }
  }

  for (const file of ["settings.json", "settings.local.json"]) {
    const settings = await readJson(path.join(configDir, file));
    const enabled = settings && typeof settings === "object" ? (settings as { enabledPlugins?: unknown }).enabledPlugins : null;
    if (enabled && typeof enabled === "object" && !Array.isArray(enabled)) {
      for (const [id, value] of Object.entries(enabled as Record<string, unknown>)) {
        if (typeof value === "boolean") row(id).enabled = value;
      }
    }
  }
  return [...rows.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// ---- the record that travels ------------------------------------------------------------------------------------

const RecordedSchema = z.object({
  version: z.literal(1),
  recorded_at: z.string(),
  plugins: z.array(z.object({ id: z.string(), name: z.string(), marketplace: z.string().nullable(), version: z.string().nullable() })),
});
export type RecordedPlugin = z.infer<typeof RecordedSchema>["plugins"][number];

const RECORD = ["claude", "plugins.json"] as const;

export async function readRecordedPlugins(ctx: AccountContext): Promise<{ recorded_at: string | null; plugins: RecordedPlugin[] }> {
  const raw = await readJson(ctx.home.resolve(...RECORD));
  const parsed = RecordedSchema.safeParse(raw);
  return parsed.success ? { recorded_at: parsed.data.recorded_at, plugins: parsed.data.plugins } : { recorded_at: null, plugins: [] };
}

/**
 * Write down which plugins this machine has, by name, marketplace and version, so an export says what to install on a new machine.
 * Only what Claude Code has installed is recorded, and nothing of the plugins themselves.
 */
export async function recordPlugins(ctx: AccountContext): Promise<RecordedPlugin[]> {
  const plugins: RecordedPlugin[] = (await readPlugins(ctx.configDir))
    .filter((p) => p.installed)
    .map((p) => ({ id: p.id, name: p.name, marketplace: p.marketplace, version: p.version }));
  const file: z.infer<typeof RecordedSchema> = { version: 1, recorded_at: new Date().toISOString(), plugins };
  await atomicWrite(ctx.home.resolve(...RECORD), `${JSON.stringify(file, null, 2)}\n`);
  return plugins;
}

export interface PluginsView {
  here: PluginRow[];
  recorded_at: string | null;
  recorded: RecordedPlugin[];
  /** Recorded on a machine this was moved from, and not installed here. */
  missing_here: RecordedPlugin[];
  /** Installed here and not in the record. */
  not_recorded: string[];
}

export async function pluginsView(ctx: AccountContext): Promise<PluginsView> {
  const here = await readPlugins(ctx.configDir);
  const { recorded_at, plugins: recorded } = await readRecordedPlugins(ctx);
  const installedIds = new Set(here.filter((p) => p.installed).map((p) => p.id));
  const recordedIds = new Set(recorded.map((p) => p.id));
  return {
    here,
    recorded_at,
    recorded,
    missing_here: recorded.filter((p) => !installedIds.has(p.id)),
    not_recorded: [...installedIds].filter((id) => !recordedIds.has(id)).sort(),
  };
}
