import path from "node:path";
import { type SkillRow, readSkillMeta, scopeInventory } from "./inventory";
import { GLOBAL_SCOPE, type SkillScope, type SkillsContext } from "./scope";

/** One skill a person can pick for a chat message. */
export interface ChatSkill {
  name: string;
  description: string;
  scope: "project" | "global";
}

/** Whether Claude Code can see this skill in the folder today. A skill that is only in the factory's store is invisible to it. */
function present(row: SkillRow): boolean {
  if (!row.valid) return false;
  if (row.source === "factory") return row.state === "in-sync" || row.state === "outdated" || row.state === "drift" || row.state === "conflict" || row.state === "foreign-copy";
  return row.source === "unmanaged" || row.source === "tool-managed" || row.source === "linked";
}

/**
 * The skills a chat message can be run with: those Claude Code will find from the project's checkout (its own folder, then the global one).
 * Only valid, present skills are offered, and a project skill wins over a global one of the same name, as it does in Claude Code.
 */
export async function listChatSkills(ctx: SkillsContext, project: string | null): Promise<ChatSkill[]> {
  const scopes: SkillScope[] = project === null ? [GLOBAL_SCOPE] : [{ kind: "project", project }, GLOBAL_SCOPE];
  const byName = new Map<string, ChatSkill>();
  for (const scope of scopes) {
    const { info, rows } = await scopeInventory(ctx, scope);
    for (const row of rows) {
      if (byName.has(row.name) || !present(row) || row.description === null || info.targetDir === null) continue;
      const meta = await readSkillMeta(path.join(info.targetDir, row.name), row.name);
      if (meta === null || meta.userInvocable === false) continue;
      byName.set(row.name, { name: row.name, description: row.description, scope: scope.kind });
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
