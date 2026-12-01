import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import { MAX_SKILL_MD_BYTES, parseSkillMd } from "../skills/skill-md";
import { scanText } from "../secrets";
import type { SkillsContext } from "../skills";
import { DECK_SKILL } from "./types";

/** What the skill's own SKILL.md says it needs to build a deck. Without these the worker can talk about decks but not make one. */
export const SKILL_REQUIRED_FILES = [
  "README.md",
  "references/workflow.md",
  "scripts/new_project.py",
  "scripts/probe_site.mjs",
  "scripts/brandbook.py",
  "scripts/build_deck.py",
  "verify/run_all.sh",
  "verify/slidediff.py",
  "verify/shots.mjs",
  "verify/sheet.mjs",
] as const;

export interface SkillHealth {
  name: string;
  dir: string;
  installed: boolean;
  /** Everything it needs is there. */
  complete: boolean;
  missing: string[];
}

export function deckSkillDir(ctx: SkillsContext): string {
  return path.join(ctx.globalDir, DECK_SKILL);
}

async function exists(p: string): Promise<boolean> {
  return stat(p).then((s) => s.isFile(), () => false);
}

export async function skillHealth(ctx: SkillsContext): Promise<SkillHealth> {
  const dir = deckSkillDir(ctx);
  const installed = await exists(path.join(dir, "SKILL.md"));
  if (!installed) return { name: DECK_SKILL, dir, installed: false, complete: false, missing: ["SKILL.md", ...SKILL_REQUIRED_FILES] };
  const missing: string[] = [];
  for (const rel of SKILL_REQUIRED_FILES) if (!(await exists(path.join(dir, rel)))) missing.push(rel);
  return { name: DECK_SKILL, dir, installed, complete: missing.length === 0, missing };
}

const backupsDir = (home: FactoryHome) => home.resolve(".local", "presentations", "worker", "skill-backups");
const BACKUP = /^SKILL-\d{8}T\d{6}(\d{3})?Z(-\d+)?\.md$/;

export interface SkillBackup {
  id: string;
  bytes: number;
}

export async function readDeckSkill(ctx: SkillsContext): Promise<{ content: string; health: SkillHealth }> {
  const health = await skillHealth(ctx);
  if (!health.installed) throw new FactoryError("presentation-skill-missing", `The skill ${DECK_SKILL} is not installed in ${ctx.globalDir}`);
  return { content: await readFile(path.join(health.dir, "SKILL.md"), "utf8"), health };
}

/** Saves the real, global SKILL.md after taking a dated copy of what is there, so a change that goes wrong can be undone. */
export async function saveDeckSkill(ctx: SkillsContext, content: string, now = new Date()): Promise<{ backup: string }> {
  const { content: before, health } = await readDeckSkill(ctx);
  if (Buffer.byteLength(content) > MAX_SKILL_MD_BYTES) throw new FactoryError("skill-invalid", `SKILL.md is larger than ${MAX_SKILL_MD_BYTES / 1024} KiB`);
  const { problems } = parseSkillMd(content, DECK_SKILL);
  if (problems.length > 0) throw new FactoryError("skill-invalid", problems.join(". "));
  const found = scanText(content);
  if (found.length > 0) throw new FactoryError("presentation-blocked", `The skill text looks like it holds a secret (line ${found[0]?.line}). Nothing was saved.`);
  const backup = await writeBackup(ctx.home, before, now);
  await atomicWrite(path.join(health.dir, "SKILL.md"), content);
  return { backup };
}

async function writeBackup(home: FactoryHome, content: string, now: Date): Promise<string> {
  const dir = backupsDir(home);
  await mkdir(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.(\d{3})Z$/, "$1Z");
  let id = `SKILL-${stamp}.md`;
  for (let n = 1; await exists(path.join(dir, id)); n++) id = `SKILL-${stamp}-${n}.md`;
  await atomicWrite(path.join(dir, id), content);
  return id;
}

export async function listSkillBackups(home: FactoryHome): Promise<SkillBackup[]> {
  const dir = backupsDir(home);
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: SkillBackup[] = [];
  for (const id of names.filter((n) => BACKUP.test(n))) out.push({ id, bytes: (await stat(path.join(dir, id))).size });
  return out.sort((a, b) => b.id.localeCompare(a.id));
}

export async function readSkillBackup(home: FactoryHome, id: string): Promise<string> {
  if (!BACKUP.test(id)) throw new FactoryError("presentation-not-found", "There is no such backup");
  try {
    return await readFile(path.join(backupsDir(home), id), "utf8");
  } catch {
    throw new FactoryError("presentation-not-found", "There is no such backup");
  }
}

/** Puts a backup back. What was there is itself backed up first, so a restore can be undone too. */
export async function restoreSkillBackup(ctx: SkillsContext, id: string, now = new Date()): Promise<{ backup: string }> {
  return saveDeckSkill(ctx, await readSkillBackup(ctx.home, id), now);
}
