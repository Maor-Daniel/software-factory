import path from "node:path";
import { z } from "zod";

/** Bump when the on-disk layout of FACTORY_HOME changes, and add a migration at the same time. */
export const SCHEMA_VERSION = 1;

/** True for a relative, normalised, forward-slash path that cannot climb out of its base. */
export function isSafeRelativePath(p: string): boolean {
  if (p === "" || p.includes("\\") || p.includes("\0")) return false;
  if (path.posix.isAbsolute(p)) return false;
  if (path.posix.normalize(p) !== p) return false;
  return !p.split("/").includes("..");
}

const safeRelativePath = z.string().refine(isSafeRelativePath, "must be a safe relative path");

const httpUrl = z.string().refine((s) => {
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}, "must be an http(s) URL");

// ---- factory.json -----------------------------------------------------------

export const FactoryManifestSchema = z.object({
  id: z.string().min(1),
  schema_version: z.number().int().positive(),
  created_at: z.string().min(1),
  /** Versions of external tools the home was last used with (filled by `doctor` and adapters). */
  tools: z.record(z.string(), z.string()).default({}),
});
export type FactoryManifest = z.infer<typeof FactoryManifestSchema>;

// ---- config/settings.yaml ---------------------------------------------------

export const AGENTS = ["claude", "codex", "opencode", "cursor", "other"] as const;

export const MissionsSettingsSchema = z.object({
  /**
   * The coding agent firstmate launches in each worker. A value with a space is a raw launch command
   * (an escape hatch for stand-in workers, where the worker finds its task id in $FM_TASK_ID).
   * It can only be set by editing this file, never over the API.
   */
  harness: z.string().min(1).default("claude"),
  /**
   * Real workers edit trust entries in ~/.claude.json and run unattended, so the factory refuses to start
   * one until the user has acknowledged that. Raw-command harnesses do not need it.
   */
  real_workers_confirmed: z.boolean().default(false),
  /** "auto" starts every worker, scouts and build workers, in Claude Code's auto permission mode. "skip-permissions" launches workers with --dangerously-skip-permissions. */
  permission_mode: z.enum(["auto", "skip-permissions"]).default("auto"),
  /**
   * Who supervises the workers. "factory" is the factory itself, calling firstmate's scripts with no agent. "first-mate" runs a real first mate,
   * a Claude Code session in the firstmate clone that supervises the crew with housekeeping-only authority, while the factory stays the person's
   * only interface. It runs an AI with shell access, so it is only turned on by acknowledging that, never over the settings API.
   */
  supervision: z.enum(["factory", "first-mate"]).default("factory"),
});
export type MissionsSettings = z.infer<typeof MissionsSettingsSchema>;

/** Workspace workers: headless Claude Code runs inside a workspace entry. */
export const WorkersSettingsSchema = z.object({
  max_concurrent: z.number().int().min(1).max(8).default(2),
  timeout_minutes: z.number().int().min(1).max(240).default(20),
});
export type WorkersSettings = z.infer<typeof WorkersSettingsSchema>;

export const SEARCH_SOURCES = ["projects", "items", "references", "workspace", "skills", "activity"] as const;
export type SearchSource = (typeof SEARCH_SOURCES)[number];

/** What the site-wide search looks in, how it orders results and how many it returns. Old settings files without it get these defaults. */
export const SearchSettingsSchema = z.object({
  sources: z.array(z.enum(SEARCH_SOURCES)).default(["projects", "items", "references", "workspace", "skills"]),
  sort: z.enum(["relevance", "newest"]).default("relevance"),
  limit: z.number().int().min(1).max(50).default(20),
  /** Look inside plan and brief text, notes and SKILL.md, not only titles and tags. */
  include_bodies: z.boolean().default(true),
});
export type SearchSettings = z.infer<typeof SearchSettingsSchema>;

/** The skill generator on the Skills screen. The model is what `claude --model` takes: an alias such as sonnet or opus, or a full model name. */
export const SkillsSettingsSchema = z.object({
  generator_model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,99}$/).default("sonnet"),
  /** The model that reviews a skill or an agent file for security. */
  security_model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,99}$/).default("sonnet"),
});
export type SkillsSettings = z.infer<typeof SkillsSettingsSchema>;

export const SettingsSchema = z.object({
  port: z.number().int().min(1024).max(65535).default(4400),
  agents: z.array(z.enum(AGENTS)).min(1).default(["claude"]),
  missions: MissionsSettingsSchema.default({ harness: "claude", real_workers_confirmed: false, permission_mode: "auto", supervision: "factory" }),
  workers: WorkersSettingsSchema.default({ max_concurrent: 2, timeout_minutes: 20 }),
  search: SearchSettingsSchema.default({ sources: ["projects", "items", "references", "workspace", "skills"], sort: "relevance", limit: 20, include_bodies: true }),
  skills: SkillsSettingsSchema.default({ generator_model: "sonnet", security_model: "sonnet" }),
});
export type Settings = z.infer<typeof SettingsSchema>;

// ---- config/stages.yaml -----------------------------------------------------

export const STAGE_IDS = ["brief", "plan", "build", "gate", "pr_ci", "merge"] as const;
export const EXECUTORS = [
  "human",
  "firstmate-scout",
  "firstmate-ship",
  "no-mistakes",
  "no-mistakes-github",
  "firstmate-merge",
] as const;

export const StageSchema = z.object({
  id: z.enum(STAGE_IDS),
  title: z.string().min(1),
  executor: z.enum(EXECUTORS),
  /** Does a human have to approve before this stage starts? */
  approval_to_enter: z.enum(["manual", "auto"]),
});
export const StagesConfigSchema = z.object({
  stages: z.array(StageSchema).min(1),
});
export type StagesConfig = z.infer<typeof StagesConfigSchema>;

/** Default gates: approve the plan (entering Build) and the merge, and everything else is automatic. */
export const DEFAULT_STAGES: StagesConfig = {
  stages: [
    { id: "brief", title: "Brief", executor: "human", approval_to_enter: "auto" },
    { id: "plan", title: "Plan", executor: "firstmate-scout", approval_to_enter: "auto" },
    { id: "build", title: "Build", executor: "firstmate-ship", approval_to_enter: "manual" },
    { id: "gate", title: "Gate", executor: "no-mistakes", approval_to_enter: "auto" },
    { id: "pr_ci", title: "PR & CI", executor: "no-mistakes-github", approval_to_enter: "auto" },
    { id: "merge", title: "Merge", executor: "firstmate-merge", approval_to_enter: "manual" },
  ],
};

// ---- projects/<name>/project.yaml -------------------------------------------

export const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export const ProjectSchema = z.object({
  name: z.string().regex(PROJECT_NAME, "letters, digits, '.', '_' or '-'; must start with a letter or digit"),
  /** Portable identity of the repo. Local checkout paths are machine-specific and live in .local/. */
  remote: z.string().min(1),
  default_branch: z.string().min(1).default("main"),
  delivery_mode: z.enum(["no-mistakes", "direct-pr", "local-only"]).default("no-mistakes"),
  skills: z.array(z.string()).default([]),
});
export type Project = z.infer<typeof ProjectSchema>;

// ---- references/index.jsonl -------------------------------------------------

export const REFERENCE_KINDS = ["site", "deck", "image", "pdf", "video", "other"] as const;

export const ReferenceSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/),
    kind: z.enum(REFERENCE_KINDS),
    title: z.string().min(1),
    url: httpUrl.optional(),
    /** Path relative to references/files/. */
    file: safeRelativePath.optional(),
    tags: z.array(z.string().min(1)).default([]),
    note: z.string().default(""),
    captured_at: z.string().min(1),
    /** Thumbnail path relative to references/files/. */
    thumb: safeRelativePath.optional(),
    /** For an uploaded file: what the factory found it to be by looking at its content, never what the browser claimed. */
    mime: z.string().optional(),
    bytes: z.number().int().nonnegative().optional(),
    /** The name the file had when it was uploaded. The stored name is a cleaned one. */
    original_name: z.string().optional(),
    /** A folder of files. Its files live under references/files/<id>/ and are found by looking at the disk, so nothing here can drift. */
    tree: z.literal(true).optional(),
  })
  .refine((r) => r.url !== undefined || r.file !== undefined || r.tree === true, "a reference needs a url, a file or to be a folder");
export type Reference = z.infer<typeof ReferenceSchema>;

const TreeKindSchema = z.enum(["image", "pdf", "video", "text", "table", "json"]);

/** The files of a folder entry as a person browses them: what the server sends, and what the web app can rely on. */
export const FileCatalogSchema = z.object({
  truncated: z.boolean(),
  files: z.array(
    z.object({
      path: safeRelativePath,
      name: z.string().min(1),
      kind: TreeKindSchema,
      bytes: z.number().int().nonnegative(),
      mtime: z.number().int().nonnegative(),
      description: z.string(),
    }),
  ),
  folders: z.array(
    z.object({
      path: safeRelativePath,
      name: z.string().min(1),
      summary: z.string(),
      kinds: z.partialRecord(TreeKindSchema, z.number().int().positive()),
      count: z.number().int().nonnegative(),
      bytes: z.number().int().nonnegative(),
    }),
  ),
  count: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});

// ---- ledger/events.jsonl ----------------------------------------------------

export const LedgerEventSchema = z.object({
  ts: z.string().min(1),
  type: z.string().min(1),
  project: z.string().optional(),
  item: z.string().optional(),
  data: z.record(z.string(), z.unknown()).default({}),
});
export type LedgerEvent = z.infer<typeof LedgerEventSchema>;
