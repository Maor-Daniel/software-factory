import { z } from "zod";
import { type GithubClient, GithubError } from "../activity/github";
import { type GithubRepo, pullUrl, repoSlug } from "../activity/repo";

/** One pull request, as the Changes screen shows it. Text is the author's and is shown as text only. The address is built by the factory. */
export interface PullRequest {
  number: number;
  title: string;
  /** The description the author wrote, cut to a size the screen can hold. */
  body: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  author: string | null;
  branch: string | null;
  base: string | null;
  created_at: string;
  updated_at: string;
  merged_at: string | null;
  closed_at: string | null;
  additions: number;
  deletions: number;
  changed_files: number;
  url: string;
}

/** One file of a pull request. `patch` is null when GitHub sent none (a binary or a very large file). */
export interface PullFile {
  filename: string;
  previous_filename: string | null;
  status: string;
  additions: number;
  deletions: number;
  patch: string | null;
  /** The patch was cut here because it was long. */
  patch_cut: boolean;
}

export interface PullFiles {
  files: PullFile[];
  /** Some files or patches are not here: the pull request has more than the factory reads, or the total size was reached. */
  truncated: boolean;
}

const PULL_FIELDS = "number,title,body,state,isDraft,author,createdAt,updatedAt,mergedAt,closedAt,headRefName,baseRefName,additions,deletions,changedFiles";

export const MAX_BODY = 8_000;
export const MAX_PATCH = 20_000;
export const MAX_PATCH_TOTAL = 400_000;
const PAGE = 100;
const MAX_PAGES = 3;

const RawPullSchema = z
  .object({
    number: z.number().int().positive(),
    title: z.string().default(""),
    body: z.string().nullish(),
    state: z.string().default("OPEN"),
    isDraft: z.boolean().default(false),
    author: z.object({ login: z.string().nullish() }).passthrough().nullish(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    mergedAt: z.string().nullish(),
    closedAt: z.string().nullish(),
    headRefName: z.string().nullish(),
    baseRefName: z.string().nullish(),
    additions: z.number().int().nonnegative().default(0),
    deletions: z.number().int().nonnegative().default(0),
    changedFiles: z.number().int().nonnegative().default(0),
  })
  .passthrough();

const RawFileSchema = z
  .object({
    filename: z.string().min(1),
    previous_filename: z.string().nullish(),
    status: z.string().default("modified"),
    additions: z.number().int().nonnegative().default(0),
    deletions: z.number().int().nonnegative().default(0),
    patch: z.string().nullish(),
  })
  .passthrough();

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function parseJsonArray(text: string, what: string): unknown[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new GithubError("github-failed", `gh printed ${what} that is not JSON`, "error");
  }
  if (!Array.isArray(raw)) throw new GithubError("github-failed", `gh printed ${what} in a shape the factory does not know`, "error");
  return raw;
}

/** The newest pull requests of a repository, in every state. */
export async function listPulls(github: GithubClient, repo: GithubRepo, limit = 50): Promise<PullRequest[]> {
  const res = await github.run(["pr", "list", "--repo", repoSlug(repo), "--state", "all", "--limit", String(Math.min(Math.max(limit, 1), 200)), "--json", PULL_FIELDS]);
  if (res.code !== 0) throw await github.classify(res.code, `${res.stderr}\n${res.stdout}`, "list the pull requests");

  const pulls: PullRequest[] = [];
  for (const item of parseJsonArray(res.stdout, "a list of pull requests")) {
    const parsed = RawPullSchema.safeParse(item);
    if (!parsed.success) continue; // one odd row must not hide the others
    const p = parsed.data;
    pulls.push({
      number: p.number,
      title: clip(p.title, 300),
      body: clip(p.body ?? "", MAX_BODY),
      state: p.state.toUpperCase() === "MERGED" || p.mergedAt ? "merged" : p.state.toUpperCase() === "CLOSED" ? "closed" : "open",
      draft: p.isDraft,
      author: p.author?.login ? clip(p.author.login, 80) : null,
      branch: p.headRefName ? clip(p.headRefName, 200) : null,
      base: p.baseRefName ? clip(p.baseRefName, 200) : null,
      created_at: p.createdAt,
      updated_at: p.updatedAt,
      merged_at: p.mergedAt || null,
      closed_at: p.closedAt || null,
      additions: p.additions,
      deletions: p.deletions,
      changed_files: p.changedFiles,
      url: pullUrl(repo, p.number),
    });
  }
  return pulls;
}

/** The files a pull request changed, with their patches. GitHub pages at 100 files, so this reads at most three pages and says when it stopped early. */
export async function getPullFiles(github: GithubClient, repo: GithubRepo, number: number): Promise<PullFiles> {
  const files: PullFile[] = [];
  let truncated = false;
  let size = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await github.run(["api", `repos/${repoSlug(repo)}/pulls/${number}/files?per_page=${PAGE}&page=${page}`]);
    if (res.code !== 0) throw await github.classify(res.code, `${res.stderr}\n${res.stdout}`, "read the files of the pull request");
    const rows = parseJsonArray(res.stdout, "a list of files");
    for (const row of rows) {
      const parsed = RawFileSchema.safeParse(row);
      if (!parsed.success) continue;
      const f = parsed.data;
      let patch = f.patch ?? null;
      let cut = false;
      if (patch !== null) {
        if (patch.length > MAX_PATCH) {
          patch = patch.slice(0, MAX_PATCH);
          cut = true;
        }
        if (size + patch.length > MAX_PATCH_TOTAL) {
          patch = null; // the pull request as a whole is too big to hold, so later files are listed without a patch
          truncated = true;
        } else size += patch.length;
      }
      files.push({
        filename: clip(f.filename, 300),
        previous_filename: f.previous_filename ? clip(f.previous_filename, 300) : null,
        status: clip(f.status, 20),
        additions: f.additions,
        deletions: f.deletions,
        patch,
        patch_cut: cut,
      });
    }
    if (rows.length < PAGE) return { files, truncated };
  }
  return { files, truncated: true };
}
