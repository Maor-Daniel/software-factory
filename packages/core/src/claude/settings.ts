import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { API_BILLING_ENV } from "./login";

/**
 * A summary of Claude Code's settings files that never contains a value.
 * Settings hold permissions, hooks and environment variables, and can hold secrets, so the factory shows their shape and nothing else.
 * It never writes them and never carries them in an export.
 */
export type ValueKind = "string" | "number" | "boolean" | "null" | "list" | "object";

export interface SettingsEntry {
  /** A key, or `parent.child` for the keys one level down. */
  path: string;
  kind: ValueKind;
  /** Items in a list, or keys in an object. */
  size: number | null;
}

export interface SettingsFile {
  file: "settings.json" | "settings.local.json";
  present: boolean;
  /** Why the file could not be summarised. */
  error: string | null;
  entries: SettingsEntry[];
  /** Names of the environment variables it sets. */
  env_names: string[];
  /** Names of the hook events it defines. */
  hook_events: string[];
  /** Things in it that could move runs off the subscription. */
  flags: string[];
}

const MAX_BYTES = 1024 * 1024;
const FILES = ["settings.json", "settings.local.json"] as const;

function kindOf(value: unknown): ValueKind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "list";
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "object";
  }
}

function sizeOf(value: unknown): number | null {
  if (Array.isArray(value)) return value.length;
  return value && typeof value === "object" ? Object.keys(value).length : null;
}

export function summarizeSettingsValue(file: SettingsFile["file"], doc: unknown): SettingsFile {
  const out: SettingsFile = { file, present: true, error: null, entries: [], env_names: [], hook_events: [], flags: [] };
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { ...out, error: "is not a JSON object" };

  for (const [key, value] of Object.entries(doc as Record<string, unknown>)) {
    out.entries.push({ path: key, kind: kindOf(value), size: sizeOf(value) });
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [child, inner] of Object.entries(value as Record<string, unknown>)) {
        out.entries.push({ path: `${key}.${child}`, kind: kindOf(inner), size: sizeOf(inner) });
      }
    }
  }

  const env = (doc as { env?: unknown }).env;
  if (env && typeof env === "object" && !Array.isArray(env)) {
    out.env_names = Object.keys(env).sort();
    const routing = out.env_names.filter((n) => (API_BILLING_ENV as readonly string[]).includes(n));
    if (routing.length > 0) out.flags.push(`env sets ${routing.join(", ")}, which can move runs off the claude.ai subscription`);
  }
  const hooks = (doc as { hooks?: unknown }).hooks;
  if (hooks && typeof hooks === "object" && !Array.isArray(hooks)) out.hook_events = Object.keys(hooks).sort();
  if ("apiKeyHelper" in (doc as object)) out.flags.push("apiKeyHelper is set, which can make Claude Code use an API key instead of the claude.ai subscription");

  out.entries.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

export async function summarizeSettings(configDir: string): Promise<SettingsFile[]> {
  const files: SettingsFile[] = [];
  for (const file of FILES) {
    const full = path.join(configDir, file);
    const info = await stat(full).catch(() => null);
    if (!info?.isFile()) {
      files.push({ file, present: false, error: null, entries: [], env_names: [], hook_events: [], flags: [] });
      continue;
    }
    if (info.size > MAX_BYTES) {
      files.push({ file, present: true, error: "is larger than 1 MiB", entries: [], env_names: [], hook_events: [], flags: [] });
      continue;
    }
    try {
      files.push(summarizeSettingsValue(file, JSON.parse(await readFile(full, "utf8"))));
    } catch {
      files.push({ file, present: true, error: "is not valid JSON", entries: [], env_names: [], hook_events: [], flags: [] });
    }
  }
  return files;
}
