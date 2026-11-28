import { chmod, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { claudeGlobalFile } from "./firstrun";

type ProjectEntry = Record<string, unknown>;

/**
 * Marks folders as trusted in Claude Code's global settings, so a worker that is started with `--add-dir` on one of them, or on a folder under it,
 * does not stop at "Adding a new directory ... Is this a directory you trust?". That answer only holds for one session, so without this every plan and
 * build worker asks again, once per folder. Claude Code also trusts what lies under a trusted folder, which is why the parent folders are enough.
 *
 * Only `hasTrustDialogAccepted` is set, and only on a folder that does not have it yet. Nothing else in the file is returned or changed.
 * A file that is missing or is not JSON is left alone: Claude Code has not been set up here, and a half-written file must not be replaced.
 * Returns the folders it newly trusted.
 *
 * ponytail: read, change, then rename in one go, which can still lose an update Claude Code writes in that instant. Lock the file if that ever shows.
 */
export async function trustClaudeFolders(dirs: string[], env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const file = claudeGlobalFile(env);
  let raw: string;
  let mode: number;
  try {
    [raw, mode] = await Promise.all([readFile(file, "utf8"), stat(file).then((s) => s.mode & 0o777)]);
  } catch {
    return [];
  }
  let parsed: { projects?: Record<string, ProjectEntry> } | null;
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];

  const projects = (parsed.projects && typeof parsed.projects === "object" ? parsed.projects : {}) as Record<string, ProjectEntry>;
  const added: string[] = [];
  for (const dir of dirs) {
    const real = await realpath(dir).catch(() => path.resolve(dir));
    const entry = projects[real];
    if (entry?.hasTrustDialogAccepted === true) continue;
    projects[real] = { ...(entry ?? {}), hasTrustDialogAccepted: true };
    added.push(real);
  }
  if (added.length === 0) return [];

  parsed.projects = projects;
  const tmp = `${file}.factory-${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { mode });
  await chmod(tmp, mode);
  await rename(tmp, file);
  return added;
}
