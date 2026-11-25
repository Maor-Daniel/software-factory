import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { getLocalPaths } from "../projects";
import { PROJECT_NAME } from "../schemas";

export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export type SkillScope = { kind: "global" } | { kind: "project"; project: string };

export const GLOBAL_SCOPE: SkillScope = { kind: "global" };

export const SkillScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("global") }),
  z.object({ kind: z.literal("project"), project: z.string().regex(PROJECT_NAME) }),
]);

export interface SkillsContext {
  home: FactoryHome;
  /** The agent's global skill folder, normally ~/.claude/skills. */
  globalDir: string;
}

export function scopeKey(scope: SkillScope): string {
  return scope.kind === "global" ? "global" : `project:${scope.project}`;
}

export function assertSkillName(name: string): void {
  if (!SKILL_NAME.test(name)) throw new FactoryError("invalid-name", `Invalid skill name: ${name}`);
}

/** Claude Code's global skill folder: $CLAUDE_CONFIG_DIR/skills, else ~/.claude/skills. */
export function defaultGlobalSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude"), "skills");
}

/** Where the factory keeps its canonical copies for a scope. */
export function storeDirFor(ctx: SkillsContext, scope: SkillScope): string {
  if (scope.kind === "global") return ctx.home.resolve("skills", "global");
  if (!PROJECT_NAME.test(scope.project)) throw new FactoryError("invalid-name", `Invalid project name: ${scope.project}`);
  return ctx.home.resolve("skills", "projects", scope.project);
}

/**
 * The skill folder an agent reads for a scope, or null when this machine has no checkout of the project.
 * Project folders are always `<checkout>/.claude/skills`.
 */
export async function targetDirFor(ctx: SkillsContext, scope: SkillScope): Promise<string | null> {
  if (scope.kind === "global") return ctx.globalDir;
  const checkout = (await getLocalPaths(ctx.home))[scope.project];
  return checkout ? path.join(checkout, ".claude", "skills") : null;
}
