import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parse } from "yaml";
import { FactoryError } from "./errors";
import type { FactoryHome } from "./home";
import { saveProject, setLocalPath } from "./projects";
import { PROJECT_NAME, type Project, ProjectSchema } from "./schemas";

const execFileP = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileP("git", ["-C", cwd, ...args], { timeout: 10_000, windowsHide: true });
    return stdout.trim() === "" ? null : stdout.trim();
  } catch {
    return null;
  }
}

/** Remote URLs can carry a password (https://user:token@host/...). The project file is exported, so drop any credentials. */
export function stripCredentials(remote: string): string {
  if (!/^https?:\/\//i.test(remote)) return remote;
  try {
    const url = new URL(remote);
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return remote;
  }
}

function defaultName(checkout: string): string {
  return path
    .basename(checkout)
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "");
}

/**
 * Register a local git checkout as a project.
 * The project is identified by its origin URL, which travels in exports; the checkout path is machine-local and stays in .local/.
 */
export async function registerProject(
  home: FactoryHome,
  checkout: string,
  opts: { name?: string } = {},
): Promise<Project> {
  const given = path.resolve(checkout);
  if (!(await stat(given).catch(() => null))?.isDirectory()) {
    throw new FactoryError("project-invalid", `Not a folder: ${given}`);
  }
  const root = await git(given, ["rev-parse", "--show-toplevel"]);
  if (root === null) throw new FactoryError("project-invalid", `Not inside a git repository: ${given}`);

  const rawRemote = await git(root, ["remote", "get-url", "origin"]);
  if (rawRemote === null) {
    throw new FactoryError(
      "project-invalid",
      "The repository has no origin remote. The factory identifies repos by their remote URL so a project can move between machines",
    );
  }
  const remote = stripCredentials(rawRemote);

  const head = await git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  const branch = head?.replace(/^origin\//, "") ?? (await git(root, ["branch", "--show-current"])) ?? "main";

  const name = opts.name ?? defaultName(root);
  if (!PROJECT_NAME.test(name)) {
    throw new FactoryError("invalid-name", `Cannot use "${name}" as a project name. Pass one with --name`);
  }

  let existing: Project | null = null;
  try {
    existing = ProjectSchema.parse(parse(await readFile(home.resolve("projects", name, "project.yaml"), "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (existing && existing.remote !== remote) {
    throw new FactoryError(
      "project-invalid",
      `A project named ${name} already exists for ${existing.remote}. Pass a different --name`,
    );
  }

  const project = await saveProject(home, { ...(existing ?? {}), name, remote, default_branch: branch });
  await setLocalPath(home, name, root);
  return project;
}
