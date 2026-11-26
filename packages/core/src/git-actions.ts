import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { FactoryError } from "./errors";
import { enclosingRepo } from "./folders";
import { cleanOutput } from "./missions/firstmate/scripts";
import { stripCredentials } from "./project-add";
import { serial } from "./queue";
import { scanFile } from "./secrets";

/**
 * The steps that turn a folder into a project the factory can build in, done from the screen instead of a terminal: put a folder under git, give it a
 * private GitHub repository, push its default branch, and set the git name, email and sign-in that those need.
 * Every step is one that the person asks for after being told exactly what it does. Each one runs `git` or `gh` with a list of arguments and never a shell,
 * refuses what a rule says no to, and never forces anything.
 */

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Run = (bin: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBuffer?: number }) => Promise<RunResult>;

/**
 * Runs a command and says how it ended. It never throws.
 * The command gets no stdin and no controlling terminal, and runs in a group of its own, so one that wants to ask something, such as ssh asking for a passphrase,
 * fails at once instead of waiting for an answer in whatever terminal the factory was started from. A timeout or an output over the limit ends the whole group,
 * including whatever the command started, and says so.
 */
export const runCommand: Run = (bin, args, opts) =>
  new Promise((resolve) => {
    const limit = opts.maxBuffer ?? 64 * 1024 * 1024;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let why: "timeout" | "overflow" | null = null;
    let done = false;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      return resolve({ code: 1, stdout: "", stderr: (e as Error).message });
    }
    const end = (code: number, note = "") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const stderr = Buffer.concat(err).toString("utf8");
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: stderr.trim() === "" ? note : stderr });
    };
    const kill = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      why = "timeout";
      kill();
    }, opts.timeoutMs ?? 30_000);
    const take = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        why = "overflow";
        kill();
        return;
      }
      into.push(chunk);
    };
    child.stdout?.on("data", take(out));
    child.stderr?.on("data", take(err));
    child.on("error", (e: NodeJS.ErrnoException) => end(e.code === "ENOENT" ? 127 : 1, e.message));
    child.on("close", (code) => {
      if (why === "overflow") return end(1, "stdout maxBuffer length exceeded");
      if (why === "timeout") return end(124, "timed out");
      end(code ?? 1);
    });
  });

export interface InitFinding {
  path: string;
  rule: string;
  line: number;
}

export interface InitPreview {
  /** The folder, with any links in its path followed. */
  folder: string;
  /** How many files would go into the first commit. Files that .gitignore leaves out are not counted. */
  files: number;
  /** The first few of them. */
  sample: string[];
  /** Places that look like a secret. Their text is never kept, only the file, the line and the rule. */
  findings: InitFinding[];
  /** Files over the size limit, which GitHub would refuse. */
  big: string[];
  /** There are more files than the limit, so none of them were looked at. */
  tooMany: boolean;
  /** The most files a first commit may hold. */
  limit: number;
  /** git has a name and email to make the commit with. */
  identity: boolean;
  hasGitignore: boolean;
  /** Why this folder cannot be put under git, or null when it can. */
  blocked: string | null;
}

export interface InitResult {
  root: string;
  branch: string;
  commit: string;
  files: number;
}

export interface GithubStatus {
  available: boolean;
  /** The account the GitHub CLI is signed in to. */
  login: string | null;
  /** The organisations that account belongs to. */
  orgs: string[];
  /** In words, why a repository cannot be created, or null when it can. */
  problem: string | null;
}

export interface PushResult {
  /** Where it went, with any password left out of the address. */
  remote: string;
  branch: string;
  commits: number;
}

/** What the server asks for. Tests replace it. */
export interface GitActionsApi {
  previewInit(folder: string): Promise<InitPreview>;
  init(folder: string): Promise<InitResult>;
  githubStatus(): Promise<GithubStatus>;
  createRepo(folder: string, req: { owner: string; name: string }): Promise<{ owner: string; name: string; url: string }>;
  push(checkout: string, branch: string): Promise<PushResult>;
  identity(): Promise<{ name: string; email: string }>;
  setIdentity(identity: { name: string; email: string }): Promise<{ name: string; email: string }>;
  setupCredentials(): Promise<{ output: string }>;
}

export interface GitActionsOptions {
  /** The environment git and gh run in. Tests point git's settings at a file of their own. */
  env?: NodeJS.ProcessEnv;
  run?: Run;
  /** The home folder, which is never made into a project. */
  homeDir?: string;
  /** The most files a first commit may hold. */
  maxFiles?: number;
  /** The largest a single file may be. GitHub refuses files over 100 MB. */
  maxFileBytes?: number;
  /** The most that listing a folder's files may print. A folder with more than that is far too big to commit, and is not listed to the end. */
  maxListBytes?: number;
}

export const MAX_INIT_FILES = 20_000;
export const MAX_INIT_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_LIST_BYTES = 8 * 1024 * 1024;

export const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
export const GITHUB_OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
export const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

const refused = (message: string) => new FactoryError("git-refused", message);
const failed = (message: string) => new FactoryError("git-failed", message);

/** What a tool said when it failed, short, with any address's password left out. */
function said(res: RunResult): string {
  const text = cleanOutput(`${res.stderr}\n${res.stdout}`, 3, 300).replace(/\/\/[^\s/@]+@/g, "//");
  return text === "" ? `it exited with ${res.code}` : text;
}

export function validIdentity(name: string, email: string): string | null {
  const n = name.trim();
  const e = email.trim();
  if (n === "" || n.length > 100 || CONTROL.test(n)) return "Give a name of 1 to 100 characters, with no control characters.";
  if (e.length > 254 || CONTROL.test(e) || !EMAIL.test(e)) return "Give an email address such as you@example.com.";
  return null;
}

export class GitActions implements GitActionsApi {
  private readonly env: NodeJS.ProcessEnv;
  private readonly run: Run;
  private readonly home: string;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly maxListBytes: number;

  constructor(opts: GitActionsOptions = {}) {
    // Nothing here may stop to ask a question on a terminal that nobody is looking at.
    this.env = { ...(opts.env ?? process.env), GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
    this.run = opts.run ?? runCommand;
    this.home = opts.homeDir ?? homedir();
    this.maxFiles = opts.maxFiles ?? MAX_INIT_FILES;
    this.maxFileBytes = opts.maxFileBytes ?? MAX_INIT_FILE_BYTES;
    this.maxListBytes = opts.maxListBytes ?? MAX_LIST_BYTES;
  }

  private git(cwd: string, args: string[], timeoutMs?: number): Promise<RunResult> {
    return this.run("git", ["-C", cwd, ...args], { env: this.env, timeoutMs });
  }

  private async folderOf(folder: string): Promise<string> {
    const root = await realpath(path.resolve(folder)).catch(() => null);
    if (root === null || !(await stat(root).catch(() => null))?.isDirectory()) throw new FactoryError("folder-not-found", `Not a folder: ${folder}`);
    return root;
  }

  private hasGitignore(root: string): Promise<boolean> {
    return stat(path.join(root, ".gitignore")).then((s) => s.isFile(), () => false);
  }

  // ---- 1. put a folder under git -------------------------------------------------------------------------------------------------

  async previewInit(folder: string): Promise<InitPreview> {
    const root = await this.folderOf(folder);
    const empty = { folder: root, files: 0, sample: [], findings: [], big: [], tooMany: false, limit: this.maxFiles, identity: false, hasGitignore: false };
    const home = await realpath(this.home).catch(() => this.home);

    const inside = await enclosingRepo(root);
    let blocked: string | null = null;
    if (root === home || path.dirname(root) === root) blocked = "This is your home folder, or the top of the disk, and not the folder of one project. Pick the folder of the project.";
    else if (inside !== null) blocked = `This folder is already inside the git checkout ${inside}. Use that checkout.`;
    const [name, email] = await Promise.all([this.git(root, ["config", "user.name"]), this.git(root, ["config", "user.email"])]);
    const identity = name.stdout.trim() !== "" && email.stdout.trim() !== "";
    if (blocked !== null) return { ...empty, identity, blocked };

    // Which files a first commit would hold, worked out without touching the folder: a throwaway git folder and this one as its work tree.
    const gitDir = await mkdtemp(path.join(tmpdir(), "sf-gitdir-"));
    let names: string[];
    try {
      await this.run("git", ["init", "--quiet", "--bare", gitDir], { env: this.env });
      const listed = await this.run("git", ["-c", "core.bare=false", "--git-dir", gitDir, "--work-tree", root, "ls-files", "-z", "--others", "--exclude-standard"], {
        cwd: root,
        env: this.env,
        timeoutMs: 60_000,
        maxBuffer: this.maxListBytes,
      });
      // A listing that does not fit is a folder with far more files than may be committed, and it is said so instead of failing.
      if (listed.code !== 0 && /maxBuffer/i.test(listed.stderr)) return { ...empty, identity, hasGitignore: await this.hasGitignore(root), files: this.maxFiles + 1, tooMany: true, blocked: null };
      if (listed.code !== 0) throw failed(`git could not list the files in this folder: ${said(listed)}`);
      names = listed.stdout.split("\0").filter((n) => n !== "");
    } finally {
      await rm(gitDir, { recursive: true, force: true });
    }

    const hasGitignore = await this.hasGitignore(root);
    const base = { ...empty, identity, hasGitignore, files: names.length, sample: names.slice(0, 12) };
    if (names.length === 0) return { ...base, blocked: "This folder has no files to commit, or .gitignore leaves out all of them." };
    if (names.length > this.maxFiles) return { ...base, tooMany: true, blocked: null };

    const findings: InitFinding[] = [];
    const big: string[] = [];
    for (const rel of names) {
      const file = path.join(root, rel);
      const info = await stat(file).catch(() => null);
      if (info === null || !info.isFile()) continue;
      if (info.size > this.maxFileBytes) {
        big.push(rel);
        continue;
      }
      for (const f of await scanFile(file).catch(() => [])) if (findings.length < 50) findings.push({ path: rel, rule: f.rule, line: f.line });
    }
    return { ...base, findings, big, blocked: null };
  }

  init(folder: string): Promise<InitResult> {
    return serial(`git-init\0${folder}`, async () => {
      const p = await this.previewInit(folder);
      if (p.blocked !== null) throw refused(p.blocked);
      if (p.tooMany) throw refused(`This folder has more than ${this.maxFiles} files to commit. Add a .gitignore for what should stay out, such as node_modules, then try again.`);
      if (p.big.length > 0) {
        throw refused(`${p.big.length === 1 ? "A file is" : `${p.big.length} files are`} over ${Math.round(this.maxFileBytes / 1024 / 1024)} MB, which is too big for GitHub: ${p.big.slice(0, 3).join(", ")}. Add ${p.big.length === 1 ? "it" : "them"} to .gitignore, then try again.`);
      }
      if (p.findings.length > 0) {
        const first = p.findings[0] as InitFinding;
        throw refused(`Something that looks like a secret was found in ${new Set(p.findings.map((f) => f.path)).size} file${p.findings.length === 1 ? "" : "s"}, for example ${first.path} on line ${first.line} (${first.rule}). Remove it, or add the file to .gitignore, then try again.`);
      }
      if (!p.identity) throw refused("git has no name and email to make the first commit with. Set them first.");

      const root = p.folder;
      const init = await this.git(root, ["init", "--quiet", "--initial-branch=main"]);
      if (init.code !== 0) throw failed(`git init failed: ${said(init)}`);
      try {
        const add = await this.git(root, ["add", "-A"], 120_000);
        if (add.code !== 0) throw failed(`git add failed: ${said(add)}`);
        const commit = await this.git(root, ["commit", "--quiet", "-m", "First commit"], 120_000);
        if (commit.code !== 0) throw failed(`The first commit failed: ${said(commit)}`);
      } catch (err) {
        // The folder had no .git before this call, so what is removed here is only what this call made.
        await rm(path.join(root, ".git"), { recursive: true, force: true });
        throw err;
      }
      const head = await this.git(root, ["rev-parse", "--short", "HEAD"]);
      return { root, branch: "main", commit: head.stdout.trim(), files: p.files };
    });
  }

  // ---- 2. a private GitHub repository --------------------------------------------------------------------------------------------

  async githubStatus(): Promise<GithubStatus> {
    const none = { available: false, login: null, orgs: [] as string[] };
    const version = await this.run("gh", ["--version"], { env: this.env, timeoutMs: 10_000 });
    if (version.code !== 0) return { ...none, problem: "The GitHub CLI is not installed. Install it with `brew install gh`, then sign in with `gh auth login`." };
    const who = await this.run("gh", ["api", "user", "-q", ".login"], { env: this.env, timeoutMs: 20_000 });
    const login = who.stdout.trim();
    if (who.code !== 0 || login === "") return { ...none, problem: "The GitHub CLI is not signed in to GitHub. Run `gh auth login` in a terminal first." };
    const orgs = await this.run("gh", ["api", "user/orgs", "-q", ".[].login"], { env: this.env, timeoutMs: 20_000 });
    return { available: true, login, orgs: orgs.code === 0 ? orgs.stdout.split("\n").map((o) => o.trim()).filter((o) => GITHUB_OWNER.test(o)) : [], problem: null };
  }

  async createRepo(folder: string, req: { owner: string; name: string }): Promise<{ owner: string; name: string; url: string }> {
    if (!GITHUB_OWNER.test(req.owner)) throw refused("That is not a GitHub account or organisation name.");
    if (!REPO_NAME.test(req.name) || req.name === "." || req.name === "..") throw refused("A repository name has letters, digits, dots, dashes and underscores, up to 100 of them.");
    const root = await this.folderOf(folder);
    const top = (await this.git(root, ["rev-parse", "--show-toplevel"])).stdout.trim();
    if (top === "") throw new FactoryError("project-not-git", `${root} is not a git repository yet. Make it one first.`);
    const origin = await this.git(top, ["remote", "get-url", "origin"]);
    if (origin.code === 0 && origin.stdout.trim() !== "") throw refused(`This repository already has an origin: ${stripCredentials(origin.stdout.trim())}. Nothing was created.`);

    const gh = await this.githubStatus();
    if (!gh.available) throw refused(gh.problem ?? "The GitHub CLI cannot be used.");
    const owners = [gh.login as string, ...gh.orgs];
    if (!owners.includes(req.owner)) throw refused(`You can create a repository under ${owners.join(", ")}, and ${req.owner} is not one of them.`);

    const made = await this.run("gh", ["repo", "create", `${req.owner}/${req.name}`, "--private", "--source", top, "--remote", "origin"], { env: this.env, timeoutMs: 90_000 });
    if (made.code !== 0) {
      if (/already exists|name already exists/i.test(`${made.stderr}\n${made.stdout}`)) throw refused(`A repository named ${req.owner}/${req.name} already exists. Pick another name.`);
      throw failed(`GitHub did not create the repository: ${said(made)}`);
    }
    const url = (await this.git(top, ["remote", "get-url", "origin"])).stdout.trim();
    if (url === "") throw failed("The repository was created, but it was not added as origin. Add it with `git remote add origin <address>`.");
    return { owner: req.owner, name: req.name, url: stripCredentials(url) };
  }

  // ---- 3. push the default branch ------------------------------------------------------------------------------------------------

  async push(checkout: string, branch: string): Promise<PushResult> {
    if (!BRANCH_NAME.test(branch) || branch.includes("..") || branch.endsWith("/") || branch.endsWith(".lock")) throw refused("That is not a branch name this can push.");
    const root = await this.folderOf(checkout);
    const top = (await this.git(root, ["rev-parse", "--show-toplevel"])).stdout.trim();
    if (top === "") throw new FactoryError("project-not-git", `${root} is not a git repository.`);
    const origin = await this.git(top, ["remote", "get-url", "origin"]);
    const url = origin.stdout.trim();
    if (origin.code !== 0 || url === "") throw new FactoryError("project-no-origin", "This repository has no origin to push to. Create or add one first.");
    if ((await this.git(top, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code !== 0) {
      throw refused(`There is no local branch ${branch} to push. Make a commit on it first.`);
    }

    const there = await this.git(top, ["ls-remote", "--exit-code", "origin", `refs/heads/${branch}`], 60_000);
    if (there.code === 0) throw refused(`origin already has ${branch}, so there is nothing to push.`);
    // 2 is the answer for "reached it, and it has no such branch". Anything else is not being able to reach it.
    if (there.code !== 2) throw failed(`Could not reach origin: ${this.signInHint(said(there))}`);

    const commits = Number((await this.git(top, ["rev-list", "--count", `refs/heads/${branch}`])).stdout.trim()) || 0;
    const pushed = await this.git(top, ["push", "--set-upstream", "origin", `refs/heads/${branch}:refs/heads/${branch}`], 180_000);
    if (pushed.code !== 0) throw failed(`The push failed: ${this.signInHint(said(pushed))}`);
    return { remote: stripCredentials(url), branch, commits };
  }

  private signInHint(text: string): string {
    return /terminal prompts disabled|could not read (?:Username|Password)|Authentication failed|Permission denied/i.test(text)
      ? `${text}. git has no way to sign in to this remote here. Set up GitHub sign-in for git first.`
      : text;
  }

  // ---- 4. git name, email and sign-in --------------------------------------------------------------------------------------------

  async identity(): Promise<{ name: string; email: string }> {
    const [name, email] = await Promise.all([
      this.run("git", ["config", "--global", "user.name"], { env: this.env }),
      this.run("git", ["config", "--global", "user.email"], { env: this.env }),
    ]);
    return { name: name.stdout.trim(), email: email.stdout.trim() };
  }

  async setIdentity(identity: { name: string; email: string }): Promise<{ name: string; email: string }> {
    const problem = validIdentity(identity.name, identity.email);
    if (problem) throw refused(problem);
    const name = identity.name.trim();
    const email = identity.email.trim();
    for (const [key, value] of [["user.name", name], ["user.email", email]] as const) {
      const res = await this.run("git", ["config", "--global", key, value], { env: this.env });
      if (res.code !== 0) throw failed(`git could not save ${key}: ${said(res)}`);
    }
    return { name, email };
  }

  async setupCredentials(): Promise<{ output: string }> {
    const gh = await this.githubStatus();
    if (!gh.available) throw refused(gh.problem ?? "The GitHub CLI cannot be used.");
    const res = await this.run("gh", ["auth", "setup-git"], { env: this.env, timeoutMs: 30_000 });
    if (res.code !== 0) throw failed(`gh auth setup-git failed: ${said(res)}`);
    return { output: cleanOutput(`${res.stdout}\n${res.stderr}`, 3, 300) };
  }
}
