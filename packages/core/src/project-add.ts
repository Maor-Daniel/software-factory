import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parse } from "yaml";
import { FactoryError } from "./errors";
import { enclosingBare } from "./folders";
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
 * What to tell someone who picked a folder that is not in a git repository. A project is a git checkout, because the factory builds in a clone of it
 * and opens pull requests from it. The factory never edits a folder, so putting it under git is a command for the person to run.
 */
export function notARepositoryMessage(folder: string): string {
  return `${folder} is not a git repository, so it cannot be a project yet. To make it one, run \`git init\` in it, make a first commit and add a remote with \`git remote add origin <address of the repository on GitHub>\`.`;
}

/** What to tell someone who picked a bare repository, which holds a project's history and has no files to build in. */
export function bareRepositoryMessage(folder: string): string {
  return `${folder} is a bare git repository, or inside one. It holds the history of a project and has no files to build in. Clone it into a new folder with \`git clone\`, and add the clone.`;
}

/**
 * What to tell someone whose repository has no remote called origin, in words that say what to do about it.
 * `others` are the names of the remotes it does have. The factory never edits a checkout, so the fix is a command for the person to run.
 * The command is between backticks, so a screen can show it as code.
 */
export function noOriginMessage(others: string[]): string {
  const why = "The factory needs one to tell repositories apart and to open pull requests.";
  if (others.length === 0) {
    return `This repository has no remote yet. ${why} Add one with \`git remote add origin <address of the repository on GitHub>\`.`;
  }
  const first = others[0] ?? "";
  return `This repository has no remote named origin, only ${others.join(", ")}. ${why} Rename ${others.length === 1 ? "it" : "one of them"} with \`git remote rename ${first} origin\`.`;
}

/**
 * Register a local git checkout as a project.
 * The project is identified by its origin URL, which travels in exports. The checkout path is machine-local and stays in .local/.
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
  if (root === null) {
    // A bare repository has no .git either, but running git init in it is exactly what must not be suggested.
    if ((await enclosingBare(given)) !== null) throw new FactoryError("project-invalid", bareRepositoryMessage(given));
    throw new FactoryError("project-not-git", notARepositoryMessage(given));
  }

  const rawRemote = await git(root, ["remote", "get-url", "origin"]);
  if (rawRemote === null) {
    const others = ((await git(root, ["remote"])) ?? "").split("\n").filter((r) => r !== "");
    throw new FactoryError("project-no-origin", noOriginMessage(others));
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
