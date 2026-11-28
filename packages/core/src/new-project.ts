import { realpath, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "./errors";
import { type GitActionsApi, REPO_NAME } from "./git-actions";
import type { FactoryHome } from "./home";
import { registerProject, stripCredentials } from "./project-add";
import { type Run, runCommand } from "./run-command";
import { PROJECT_NAME, type Project } from "./schemas";
import { scanText } from "./secrets";

/**
 * Starts a project from nothing: a new folder, a git repository with a first commit, a private GitHub repository for it, the push, and the project itself.
 * It is one operation that can be run again. A step whose result is already there is skipped, so after a failure the same request carries on where it stopped.
 * The only folder it ever removes is one it made in the same call, and only when it is still just the two files it wrote.
 */

export const NEW_PROJECT_BRANCH = "main";
export const MAX_IDEA_CHARS = 4000;

export type NewProjectStep = "folder" | "git" | "repository" | "push" | "project";

export interface NewProjectRequest {
  name: string;
  parent: string;
  owner: string;
  /** What the project is for, in the person's own words. It goes into the README. */
  idea?: string;
}

export interface NewProjectResult {
  folder: string;
  /** The GitHub repository, with any password left out. */
  remote: string;
  project: Project;
  /** The steps this call did, and the ones it found already done. */
  done: NewProjectStep[];
  skipped: NewProjectStep[];
}

const refused = (message: string) => new FactoryError("git-refused", message);
const escapeRe = (text: string) => text.replace(/[^\w-]/g, "\\$&");

/** The text of the README a new project starts with. */
export function seedReadme(name: string, idea: string | undefined): string {
  const text = (idea ?? "").trim();
  return text === "" ? `# ${name}\n` : `# ${name}\n\n${text}\n`;
}

export const SEED_GITIGNORE = "node_modules/\n.DS_Store\n.env\n.env.*\n!.env.example\n*.log\n";

/** The idea must be plain text of a sensible size, and must not hold what looks like a secret, because it is committed and pushed. */
export function checkIdea(idea: string | undefined): void {
  if (idea === undefined) return;
  if (idea.length > MAX_IDEA_CHARS) throw refused(`The idea is longer than ${MAX_IDEA_CHARS} characters. Make it shorter. It can be said in more detail later.`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is looked for
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(idea)) throw refused("The idea has control characters in it. Use plain text.");
  const found = scanText(idea);
  if (found[0]) throw refused(`Line ${found[0].line} of the idea looks like a secret (${found[0].rule}). It would be committed and pushed to GitHub, so take it out.`);
}

export interface NewProjectOptions {
  env?: NodeJS.ProcessEnv;
  run?: Run;
}

export async function createNewProject(
  home: FactoryHome,
  actions: GitActionsApi,
  req: NewProjectRequest,
  opts: NewProjectOptions = {},
): Promise<NewProjectResult> {
  const env = { ...(opts.env ?? process.env), GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" };
  const run = opts.run ?? runCommand;
  const git = (cwd: string, args: string[], timeoutMs = 60_000) => run("git", ["-C", cwd, ...args], { env, timeoutMs });
  const done: NewProjectStep[] = [];
  const skipped: NewProjectStep[] = [];
  // A failure says what was already done, so the person knows that running it again carries on instead of starting over.
  const step = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof FactoryError) {
        const so = done.length === 0 ? "nothing yet" : done.join(", ");
        throw new FactoryError(err.code, `${err.message} Done so far: ${so}. Run it again to carry on from here.`);
      }
      throw err;
    }
  };

  if (!PROJECT_NAME.test(req.name) || !REPO_NAME.test(req.name) || req.name.endsWith(".git")) {
    throw refused("A project name starts with a letter or digit and has only letters, digits, dots, dashes and underscores, up to 100 of them.");
  }
  checkIdea(req.idea);

  // A folder that is already there is only carried on with when it is a repository that an earlier call of this made.
  const parent = await realpath(path.resolve(req.parent)).catch(() => null);
  const target = parent === null ? null : path.join(parent, req.name);
  let folder: string;
  let made = false;
  if (target !== null && (await stat(target).catch(() => null)) !== null) {
    const top = await git(target, ["rev-parse", "--show-toplevel"]);
    const root = top.code === 0 ? await realpath(top.stdout.trim()).catch(() => "") : "";
    if (root !== target) throw refused(`${target} already exists, and it is not a project this started. Pick another name, or another place.`);
    const origin = stripCredentials((await git(target, ["remote", "get-url", "origin"])).stdout.trim());
    if (origin !== "" && !new RegExp(`/${escapeRe(req.owner)}/${escapeRe(req.name)}(?:\\.git)?/?$`, "i").test(origin)) {
      throw refused(`${target} already exists, and its origin is ${origin}, not ${req.owner}/${req.name}. Pick another name, or another place.`);
    }
    const ref = `refs/heads/${NEW_PROJECT_BRANCH}`;
    const count = (await git(target, ["rev-list", "--count", ref])).stdout.trim();
    const subject = (await git(target, ["log", "-1", "--format=%s", ref])).stdout.trim();
    const files = (await git(target, ["ls-tree", "-r", "--name-only", ref])).stdout.split("\n").filter(Boolean).sort().join(",");
    if (count !== "1" || subject !== "First commit" || files !== ".gitignore,README.md") {
      throw refused(`${target} already exists, and it is not a project this started. Pick another name, or another place.`);
    }
    folder = target;
    skipped.push("folder");
  } else {
    folder = (await step(() => actions.createFolder(req.parent, req.name))).folder;
    made = true;
    done.push("folder");
  }

  // 1. the repository, with a README and a .gitignore as its first commit
  if ((await git(folder, ["rev-parse", "--verify", "--quiet", `refs/heads/${NEW_PROJECT_BRANCH}`])).code === 0) skipped.push("git");
  else {
    try {
      await step(async () => {
        if (made) {
          await writeFile(path.join(folder, "README.md"), seedReadme(req.name, req.idea), { flag: "wx" });
          await writeFile(path.join(folder, ".gitignore"), SEED_GITIGNORE, { flag: "wx" });
        }
        await actions.init(folder);
      });
      done.push("git");
    } catch (err) {
      // Nothing of the person's is in a folder that was made a moment ago, and one left behind would stop the next try.
      if (made && (await stat(path.join(folder, ".git")).catch(() => null)) === null) {
        await unlink(path.join(folder, "README.md")).catch(() => {});
        await unlink(path.join(folder, ".gitignore")).catch(() => {});
        await rmdir(folder).catch(() => {});
      }
      throw err;
    }
  }

  // 2. the private GitHub repository, which also becomes origin
  let remote = (await git(folder, ["remote", "get-url", "origin"])).stdout.trim();
  if (remote !== "") skipped.push("repository");
  else {
    remote = (await step(() => actions.createRepo(folder, { owner: req.owner, name: req.name }))).url;
    done.push("repository");
  }

  // 3. the first push, unless origin already has the branch
  if ((await git(folder, ["ls-remote", "--exit-code", "origin", `refs/heads/${NEW_PROJECT_BRANCH}`])).code === 0) skipped.push("push");
  else {
    await step(() => actions.push(folder, NEW_PROJECT_BRANCH, remote));
    done.push("push");
  }

  // 4. the project
  const project = await step(() => registerProject(home, folder, { name: req.name }));
  done.push("project");
  return { folder, remote: stripCredentials(remote), project, done, skipped };
}
