import { readFile } from "node:fs/promises";
import path from "node:path";
import { frontmatter } from "../claude/items";
import { type AccountContext, parseItemId, storePathFor, targetPathFor } from "../claude/paths";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { type SkillsContext, assertSkillName, readSkillMeta, storeDirFor } from "../skills";

/** Shared by the workers and the interviews: the Claude account agent a run may act as, and the factory skills it may be given. */
const invalid = (m: string) => new FactoryError("worker-invalid", m);

/** The agent's file: the factory's copy, else the account's own. */
export async function agentBody(account: AccountContext, id: string): Promise<{ name: string; text: string }> {
  const ref = parseItemId(id);
  for (const file of [storePathFor(account, ref), targetPathFor(account, ref)]) {
    try {
      return { name: ref.name, text: await readFile(file, "utf8") };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  throw invalid(`No agent ${ref.name} in the factory or the account`);
}

/** The id of an agent that exists, or an error. */
export async function checkAgent(account: AccountContext, id: string): Promise<string> {
  const ref = parseItemId(id);
  if (ref.kind !== "agent") throw invalid(`Not an agent: ${id}`);
  await agentBody(account, ref.id);
  return ref.id;
}

/** The `--agents` and `--agent` flags that make a run act as the agent. */
export async function agentArgs(account: AccountContext, id: string): Promise<string[]> {
  const { name, text } = await agentBody(account, id);
  const fm = frontmatter(text) ?? {};
  const body = text.replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---[ \t]*(?:\n|$)/, "");
  const def: Record<string, unknown> = { description: typeof fm.description === "string" ? fm.description : name, prompt: body };
  if (typeof fm.model === "string") def.model = fm.model;
  return ["--agents", JSON.stringify({ [name]: def }), "--agent", name];
}

export async function resolveSkills(home: FactoryHome, globalDir: string, names: string[]) {
  const ctx: SkillsContext = { home, globalDir };
  const out: { name: string; description: string | null; path: string }[] = [];
  for (const name of names) {
    assertSkillName(name);
    const dir = path.join(storeDirFor(ctx, { kind: "global" }), name);
    const meta = await readSkillMeta(dir, name);
    if (!meta) throw invalid(`No skill ${name} in the factory`);
    out.push({ name, description: meta.description, path: path.join(dir, "SKILL.md") });
  }
  return out;
}
