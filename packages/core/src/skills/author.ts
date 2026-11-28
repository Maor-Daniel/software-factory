import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parse, stringify } from "yaml";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import { isSafeRelativePath } from "../schemas";
import { scanText } from "../secrets";
import { APP_MANAGED, TOOL_MANAGED, scopeInventory } from "./inventory";
import { assertProject, copyIntoStore, lstatOrNull, suffix } from "./internal";
import { saveSkillMd } from "./ops";
import { MAX_SKILL_MD_BYTES, parseSkillMd } from "./skill-md";
import { SKILL_NAME, type SkillScope, type SkillsContext, assertSkillName, storeDirFor } from "./scope";
import { MAX_SKILL_BYTES, MAX_SKILL_FILES, listTree } from "./tree";

const execFileP = promisify(execFile);

/** SKILL.md as a person fills it in: the frontmatter every skill needs, then the instructions. */
export function buildSkillMd(input: { name: string; description: string; body: string }): string {
  const description = input.description.replace(/\s+/g, " ").trim();
  // lineWidth 0 keeps the description on one line, however long, and the library quotes whatever needs it (a colon, a leading dash).
  const front = stringify({ name: input.name, description }, { lineWidth: 0 }).trimEnd();
  return `---\n${front}\n---\n\n${input.body.replace(/\r\n?/g, "\n").trim()}\n`;
}

function secretError(what: string, hits: ReturnType<typeof scanText>): FactoryError {
  return new FactoryError("skill-invalid", `${what} appears to contain a secret (${hits.map((h) => `line ${h.line}, ${h.rule}`).join("; ")}). A secret kept in the factory would stop every export, so remove it first`);
}

function refuseSecrets(what: string, text: string): void {
  const hits = scanText(text);
  if (hits.length > 0) throw secretError(what, hits);
}

function assertNotManagedByAnotherTool(name: string): void {
  if (TOOL_MANAGED.has(name) || APP_MANAGED.has(name)) {
    throw new FactoryError("skill-blocked", `${name} is a name that another tool manages, so a skill cannot be made with it`);
  }
}

export interface SkillDraftInput {
  name: string;
  description: string;
  body: string;
}

/**
 * Everything wrong with a skill that is about to be made, in the order a person would hit it. Empty means createSkill would accept it
 * (but for a name the factory already has). createSkill throws the first, and the skill generator shows them all.
 */
export function skillDraftProblems(input: SkillDraftInput): FactoryError[] {
  const out: FactoryError[] = [];
  if (!SKILL_NAME.test(input.name)) out.push(new FactoryError("invalid-name", `Invalid skill name: ${input.name}`));
  else if (TOOL_MANAGED.has(input.name) || APP_MANAGED.has(input.name)) {
    out.push(new FactoryError("skill-blocked", `${input.name} is a name that another tool manages, so a skill cannot be made with it`));
  }
  if (input.description.trim() === "") out.push(new FactoryError("skill-invalid", "A skill needs a description that says when the agent should use it"));
  if (input.body.trim() === "") out.push(new FactoryError("skill-invalid", "A skill needs instructions for the agent"));
  if (out.length > 0) return out;

  const text = buildSkillMd(input);
  if (Buffer.byteLength(text) > MAX_SKILL_MD_BYTES) return [new FactoryError("skill-invalid", `SKILL.md is larger than ${MAX_SKILL_MD_BYTES / 1024} KiB`)];
  const { problems } = parseSkillMd(text, input.name);
  if (problems.length > 0) return [new FactoryError("skill-invalid", problems.join("; "))];
  const hits = scanText(text);
  if (hits.length > 0) return [secretError("This skill", hits)];
  return [];
}

/** Whether the factory already has a skill with this name in this scope. */
export async function skillExistsInStore(ctx: SkillsContext, scope: SkillScope, name: string): Promise<boolean> {
  return SKILL_NAME.test(name) && (await lstatOrNull(path.join(storeDirFor(ctx, scope), name))) !== null;
}

/** Make a new skill in the factory. It is not installed anywhere until the person installs it. */
export async function createSkill(ctx: SkillsContext, scope: SkillScope, input: SkillDraftInput): Promise<{ name: string }> {
  const [first] = skillDraftProblems(input);
  if (first && (first.code === "invalid-name" || first.code === "skill-blocked")) throw first;
  await assertProject(ctx, scope);
  if (first) throw first;
  const text = buildSkillMd(input);

  const storeRoot = storeDirFor(ctx, scope);
  const storePath = path.join(storeRoot, input.name);
  if (await skillExistsInStore(ctx, scope, input.name)) throw new FactoryError("skill-exists", `The factory already has a skill named ${input.name}`);
  await mkdir(storeRoot, { recursive: true });
  const staging = path.join(storeRoot, `.${input.name}.new-${suffix()}`);
  try {
    await atomicWrite(path.join(staging, "SKILL.md"), text);
    await rename(staging, storePath);
  } catch (err) {
    await rm(staging, { recursive: true, force: true });
    throw err;
  }
  return { name: input.name };
}

/** What a folder of skill files says about itself, or why it cannot be a skill. */
async function skillAt(dir: string): Promise<{ name: string; description: string | null; problems: string[] }> {
  let text: string;
  try {
    text = await readFile(path.join(dir, "SKILL.md"), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { name: "", description: null, problems: ["there is no SKILL.md"] };
    throw err;
  }
  const meta = parseSkillMd(text);
  const problems = [...meta.problems];
  const name = meta.name ?? "";
  // The folder a skill is kept in is named after the skill, so the name in SKILL.md has to be one a folder can have.
  if (name !== "" && !SKILL_NAME.test(name)) problems.push(`the name "${name}" can only use letters, digits, dots, dashes and underscores`);
  return { name, description: meta.description, problems };
}

/** Copy a skill from a folder on this machine into the factory. The folder is read and never changed, and the skill is not installed. */
export async function importSkillFolder(ctx: SkillsContext, scope: SkillScope, folder: string): Promise<{ name: string; files: number }> {
  await assertProject(ctx, scope);
  let real: string;
  try {
    real = await realpath(folder);
  } catch {
    throw new FactoryError("skill-not-found", `Not a folder: ${folder}`);
  }
  if (!(await stat(real)).isDirectory()) throw new FactoryError("skill-invalid", `Not a folder: ${folder}`);

  const found = await skillAt(real);
  if (found.problems.length > 0 || found.name === "") throw new FactoryError("skill-invalid", `${path.basename(real)} cannot be a skill: ${found.problems.join(", ")}`);
  assertNotManagedByAnotherTool(found.name);
  const { files } = await copyIntoStore(ctx, scope, found.name, real);
  return { name: found.name, files: files.length };
}

// ---- a skill's other files ------------------------------------------------------------------------------------------

export const MAX_FILE_TEXT_BYTES = 256 * 1024;

export interface SkillFileView {
  path: string;
  size: number;
  executable: boolean;
  /** The text, or null for a file that is binary or too large to show. */
  text: string | null;
  binary: boolean;
  tooLarge: boolean;
  /** Only the factory's own copy of a skill can be edited. What sits in a skill folder is shown as it is. */
  editable: boolean;
}

async function skillFolder(ctx: SkillsContext, scope: SkillScope, name: string): Promise<{ dir: string; editable: boolean }> {
  assertSkillName(name);
  await assertProject(ctx, scope);
  const { rows } = await scopeInventory(ctx, scope);
  const row = rows.find((r) => r.name === name);
  if (!row) throw new FactoryError("skill-not-found", `No skill named ${name}`);
  if (row.inStore) return { dir: path.join(storeDirFor(ctx, scope), name), editable: true };
  if (row.targetPath && row.source !== "app-managed" && row.source !== "tool-managed") return { dir: row.targetPath, editable: false };
  throw new FactoryError("skill-blocked", `${name} is managed by something else, so its files are not shown`);
}

/**
 * One file of a skill. The file has to be one that listTree finds, and listTree refuses a link anywhere in the folder, so a path cannot
 * be made to read something outside it.
 */
export async function readSkillFile(ctx: SkillsContext, scope: SkillScope, name: string, rel: string): Promise<SkillFileView> {
  const { dir, editable } = await skillFolder(ctx, scope, name);
  const file = (await listTree(dir)).find((f) => f.path === rel);
  if (!file) throw new FactoryError("skill-not-found", `${name} has no file ${rel}`);
  const view = { path: file.path, size: file.size, executable: file.executable, editable };
  if (file.size > MAX_FILE_TEXT_BYTES) return { ...view, text: null, binary: false, tooLarge: true };
  const buf = await readFile(path.join(dir, ...file.path.split("/")));
  if (buf.subarray(0, 8192).includes(0)) return { ...view, text: null, binary: true, tooLarge: false };
  return { ...view, text: buf.toString("utf8"), binary: false, tooLarge: false };
}

const FILE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_DEPTH = 6;

/** A path for a file that is new: plain names, no hidden folders and not too deep. */
function assertNewFilePath(rel: string): void {
  const segments = rel.split("/");
  if (!isSafeRelativePath(rel) || rel.length > 200 || segments.length > MAX_DEPTH || !segments.every((s) => FILE_SEGMENT.test(s))) {
    throw new FactoryError("skill-invalid", `${rel} cannot be a file name here. Use letters, digits, dots, dashes and underscores, with folders separated by /`);
  }
}

/** Write one file of a skill in the factory's copy, a new one or an edit of one that is there. SKILL.md goes through the same checks as ever. */
export async function writeSkillFile(ctx: SkillsContext, scope: SkillScope, name: string, rel: string, content: string): Promise<{ created: boolean }> {
  const { dir, editable } = await skillFolder(ctx, scope, name);
  if (!editable) throw new FactoryError("skill-blocked", `${name} is not in the factory yet. Adopt it first, and then its files can be edited`);
  if (rel === "SKILL.md") {
    await saveSkillMd(ctx, scope, name, content);
    return { created: false };
  }
  const bytes = Buffer.byteLength(content);
  if (bytes > MAX_FILE_TEXT_BYTES) throw new FactoryError("skill-invalid", `A file here can be at most ${MAX_FILE_TEXT_BYTES / 1024} KiB`);
  if (content.includes("\0")) throw new FactoryError("skill-invalid", "Only text can be saved here");
  refuseSecrets(rel, content);

  const files = await listTree(dir);
  const existing = files.find((f) => f.path === rel);
  const target = path.join(dir, ...rel.split("/"));
  if (existing) {
    const before = await readFile(target);
    if (before.subarray(0, 8192).includes(0) || existing.size > MAX_FILE_TEXT_BYTES) throw new FactoryError("skill-invalid", `${rel} is not a text file the factory can edit`);
    await atomicWrite(target, content, existing.executable ? 0o755 : 0o644);
    return { created: false };
  }

  assertNewFilePath(rel);
  if (files.length + 1 > MAX_SKILL_FILES) throw new FactoryError("skill-invalid", `A skill can have at most ${MAX_SKILL_FILES} files`);
  if (files.reduce((n, f) => n + f.size, 0) + bytes > MAX_SKILL_BYTES) throw new FactoryError("skill-invalid", `A skill can be at most ${MAX_SKILL_BYTES / 1024 / 1024} MiB`);
  // A name that is already used as a file or as a folder would be written over or into, so say so.
  if (files.some((f) => f.path.startsWith(`${rel}/`))) throw new FactoryError("skill-invalid", `${rel} is a folder`);
  const segments = rel.split("/");
  for (let i = 1; i < segments.length; i++) {
    if (files.some((f) => f.path === segments.slice(0, i).join("/"))) throw new FactoryError("skill-invalid", `${segments.slice(0, i).join("/")} is a file, so ${rel} cannot go inside it`);
  }
  await atomicWrite(target, content);
  await chmod(target, 0o644);
  return { created: true };
}

/** Delete one file from the factory's copy of a skill, and the folders it leaves empty. SKILL.md stays, because a skill is not a skill without it. */
export async function deleteSkillFile(ctx: SkillsContext, scope: SkillScope, name: string, rel: string): Promise<void> {
  const { dir, editable } = await skillFolder(ctx, scope, name);
  if (!editable) throw new FactoryError("skill-blocked", `${name} is not in the factory yet. Adopt it first, and then its files can be edited`);
  if (rel === "SKILL.md") throw new FactoryError("skill-invalid", "SKILL.md cannot be deleted. Delete the whole skill instead");
  if (!(await listTree(dir)).some((f) => f.path === rel)) throw new FactoryError("skill-not-found", `${name} has no file ${rel}`);
  await unlink(path.join(dir, ...rel.split("/")));
  const segments = rel.split("/");
  for (let i = segments.length - 1; i > 0; i--) {
    const folder = path.join(dir, ...segments.slice(0, i));
    if ((await readdir(folder)).length > 0) break;
    await rmdir(folder);
  }
}

// ---- skills on GitHub -----------------------------------------------------------------------------------------------

export interface GithubSource {
  owner: string;
  repo: string;
  /** A branch or tag. Null means the repository's default branch. */
  ref: string | null;
  /** A folder inside the repository to look in. Null means all of it. */
  path: string | null;
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function badSource(): FactoryError {
  return new FactoryError("skill-invalid", "Give a GitHub repository as owner/name, or as an address like https://github.com/owner/name");
}

/**
 * A GitHub repository from what a person pastes: owner/name, github.com/owner/name, an https address with or without .git, or a
 * /tree/<branch>/<folder> address. Only github.com over https is accepted, and nothing in it can be read by git as an option or another place.
 */
export function parseGithubSource(text: string): GithubSource {
  let rest = text.trim().replace(/\/+$/, "");
  const url = /^(?:https:\/\/)?(?:www\.)?github\.com\/(.*)$/i.exec(rest);
  if (url) rest = url[1] as string;
  else if (/^[a-z][a-z0-9+.-]*:/i.test(rest) || rest.startsWith("//") || rest.startsWith("-")) throw badSource();
  if (rest.includes("?") || rest.includes("#") || rest.includes("\\") || rest.includes("@") || rest.includes(" ")) throw badSource();

  const parts = rest.split("/").filter((p) => p !== "");
  const [owner, repoRaw, ...more] = parts;
  const repo = repoRaw?.replace(/\.git$/i, "");
  if (!owner || !repo || !OWNER.test(owner) || !REPO.test(repo) || repo === "." || repo === "..") throw badSource();

  let ref: string | null = null;
  let sub = more;
  if (more[0] === "tree" || more[0] === "blob") {
    ref = more[1] ?? null;
    sub = more.slice(2);
    if (ref === null || !REF.test(ref) || ref.includes("..") || ref.endsWith(".") || ref.endsWith(".lock")) throw badSource();
  }
  const subpath = sub.join("/");
  if (subpath !== "" && (!isSafeRelativePath(subpath) || subpath.length > 200 || !sub.every((s) => FILE_SEGMENT.test(s)))) throw badSource();
  return { owner, repo, ref, path: subpath === "" ? null : subpath };
}

export interface FoundSkill {
  /** Where the skill is in the repository. */
  path: string;
  name: string;
  description: string | null;
  /** Why it cannot be imported. Empty when it can. */
  problems: string[];
  files: number;
  bytes: number;
  /** The factory already has a skill with this name. */
  exists: boolean;
}

/** Puts a repository's files in a folder. The default uses git, and tests use a folder they made. */
export type CloneFn = (source: GithubSource, dest: string) => Promise<void>;

const CLONE_TIMEOUT_MS = 90_000;

/**
 * A shallow clone of a public repository over https. No prompt for a password is ever shown and no hook from the repository can run,
 * and git is held to https so a repository cannot send it to another protocol.
 */
export const cloneFromGithub: CloneFn = async (source, dest) => {
  const args = [
    "-c", "core.hooksPath=/dev/null",
    "-c", "protocol.allow=never",
    "-c", "protocol.https.allow=always",
    "clone", "--quiet", "--depth", "1", "--single-branch", "--no-tags",
    ...(source.ref ? ["--branch", source.ref] : []),
    "--", `https://github.com/${source.owner}/${source.repo}.git`, dest,
  ];
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo", GIT_ALLOW_PROTOCOL: "https" };
  try {
    await execFileP("git", args, { env, timeout: CLONE_TIMEOUT_MS, windowsHide: true });
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim().split("\n").pop() ?? "";
    const timedOut = (err as { killed?: boolean }).killed === true;
    throw new FactoryError(
      "skill-unavailable",
      timedOut
        ? `GitHub took too long to answer for ${source.owner}/${source.repo}`
        : `Could not get ${source.owner}/${source.repo} from GitHub${stderr ? `: ${stderr}` : ""}. It has to be a public repository${source.ref ? `, and ${source.ref} has to be a branch or tag in it` : ""}`,
    );
  }
};

const SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_SEARCH_DEPTH = 4;
const MAX_FOUND = 100;

async function scanForSkills(root: string, start: string): Promise<{ dir: string; rel: string }[]> {
  const found: { dir: string; rel: string }[] = [];
  async function walk(rel: string, depth: number): Promise<void> {
    if (found.length >= MAX_FOUND) return;
    const dir = rel === "" ? root : path.join(root, ...rel.split("/"));
    if ((await lstatOrNull(path.join(dir, "SKILL.md")))?.isFile()) {
      found.push({ dir, rel });
      return; // a skill's own folders are part of it, not more skills
    }
    if (depth >= MAX_SEARCH_DEPTH) return;
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory() && !entry.isSymbolicLink() && !SKIP_DIRS.has(entry.name)) await walk(rel === "" ? entry.name : `${rel}/${entry.name}`, depth + 1);
    }
  }
  await walk(start, 0);
  return found;
}

async function withClone<T>(source: GithubSource, clone: CloneFn, work: (root: string) => Promise<T>): Promise<T> {
  const tmp = await mkdtemp(path.join(tmpdir(), "sf-skills-"));
  try {
    const dest = path.join(tmp, "repo");
    await clone(source, dest);
    return await work(dest);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function describeSkills(ctx: SkillsContext, scope: SkillScope, root: string, source: GithubSource): Promise<{ skill: FoundSkill; dir: string }[]> {
  const start = source.path ?? "";
  if (start !== "" && !(await lstatOrNull(path.join(root, ...start.split("/"))))?.isDirectory()) {
    throw new FactoryError("skill-not-found", `${source.owner}/${source.repo} has no folder ${start}`);
  }
  const out: { skill: FoundSkill; dir: string }[] = [];
  for (const { dir, rel } of await scanForSkills(root, start)) {
    const at = await skillAt(dir);
    let files = 0;
    let bytes = 0;
    const problems = [...at.problems];
    try {
      const tree = await listTree(dir);
      files = tree.length;
      bytes = tree.reduce((n, f) => n + f.size, 0);
    } catch (err) {
      if (!(err instanceof FactoryError)) throw err;
      problems.push(err.message);
    }
    const exists = at.name !== "" && SKILL_NAME.test(at.name) ? (await lstatOrNull(path.join(storeDirFor(ctx, scope), at.name))) !== null : false;
    out.push({ dir, skill: { path: rel === "" ? "." : rel, name: at.name, description: at.description, problems, files, bytes, exists } });
  }
  return out;
}

/** Look in a public GitHub repository for skills, and say what each one is. Nothing is kept. */
export async function discoverGithubSkills(ctx: SkillsContext, scope: SkillScope, source: GithubSource, clone: CloneFn = cloneFromGithub): Promise<FoundSkill[]> {
  await assertProject(ctx, scope);
  const found = await withClone(source, clone, (root) => describeSkills(ctx, scope, root, source));
  return found.map((f) => f.skill);
}

export interface GithubImportResult {
  imported: string[];
  skipped: { name: string; reason: string }[];
}

/**
 * Bring the chosen skills of a repository into the factory. A skill that cannot be imported, or that the factory already has, is skipped
 * with the reason, and the others go ahead. Nothing is installed.
 */
export async function importGithubSkills(ctx: SkillsContext, scope: SkillScope, source: GithubSource, names: string[], clone: CloneFn = cloneFromGithub): Promise<GithubImportResult> {
  await assertProject(ctx, scope);
  if (names.length === 0) throw new FactoryError("skill-invalid", "Choose at least one skill to import");
  return withClone(source, clone, async (root) => {
    const found = await describeSkills(ctx, scope, root, source);
    const result: GithubImportResult = { imported: [], skipped: [] };
    for (const name of [...new Set(names)]) {
      const matches = found.filter((f) => f.skill.name === name);
      if (matches.length === 0) {
        result.skipped.push({ name, reason: "it is not in that repository" });
        continue;
      }
      if (matches.length > 1) {
        result.skipped.push({ name, reason: `the repository has ${matches.length} skills with that name` });
        continue;
      }
      const { skill, dir } = matches[0] as (typeof found)[number];
      if (skill.problems.length > 0) {
        result.skipped.push({ name, reason: skill.problems.join(", ") });
        continue;
      }
      try {
        assertNotManagedByAnotherTool(name);
        await copyIntoStore(ctx, scope, name, dir);
        result.imported.push(name);
      } catch (err) {
        if (!(err instanceof FactoryError)) throw err;
        result.skipped.push({ name, reason: err.message });
      }
    }
    return result;
  });
}
