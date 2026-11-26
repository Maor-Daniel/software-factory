import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** Where Claude Code keeps its global settings: in the folder $CLAUDE_CONFIG_DIR names when it is set, and in the home folder otherwise. */
export function claudeGlobalFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR ? path.join(path.resolve(env.CLAUDE_CONFIG_DIR), ".claude.json") : path.join(env.HOME || homedir(), ".claude.json");
}

/**
 * Whether Claude Code has been through its first-run screens, the text style and the welcome, which it records as `hasCompletedOnboarding` in its global
 * settings file. A worker started before that stops at the first screen and waits for someone to answer it, and nothing can answer it for it.
 * Only that one flag is read. The file also holds account details and the history of every folder, and none of that is looked at, returned or kept.
 */
export async function claudeFirstRunDone(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(claudeGlobalFile(env), "utf8")) as { hasCompletedOnboarding?: unknown } | null;
    return parsed?.hasCompletedOnboarding === true;
  } catch {
    // No file, or one that is not JSON: Claude Code has not been set up here, or is about to say so itself.
    return false;
  }
}
