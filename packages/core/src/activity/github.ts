import { tmpdir } from "node:os";
import { z } from "zod";
import { FactoryError } from "../errors";
import { type ExecFn, nodeExec } from "../missions/firstmate/scripts";
import { type GithubRepo, repoSlug, runUrl } from "./repo";

/**
 * What the factory knows about one GitHub Actions run. The text is GitHub's and is shown as text only.
 * The address is built by the factory, never copied from the output.
 */
export interface CiRun {
  id: number;
  workflow: string;
  title: string | null;
  /** queued, in_progress or completed. */
  status: string;
  /** success, failure, cancelled, skipped, timed_out and so on, once the run is completed. */
  conclusion: string | null;
  branch: string | null;
  event: string;
  created_at: string;
  updated_at: string;
  url: string;
}

/** The fields the M0 spike verified, plus the run's title. */
const FIELDS = "databaseId,workflowName,displayTitle,status,conclusion,headBranch,event,createdAt,updatedAt";

const RawRunSchema = z
  .object({
    databaseId: z.number().int().positive(),
    workflowName: z.string().default(""),
    displayTitle: z.string().nullish(),
    status: z.string().default("unknown"),
    conclusion: z.string().nullish(),
    headBranch: z.string().nullish(),
    event: z.string().default(""),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .passthrough();

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export type GithubFailure = "gh-missing" | "signed-out" | "rate-limited" | "not-found" | "error";

/** Why GitHub could not be read. The cause decides what the screen says and whether to wait before asking again. */
export class GithubError extends FactoryError {
  constructor(
    code: "github-unavailable" | "github-rate-limited" | "github-failed",
    message: string,
    readonly reason: GithubFailure,
    /** For a rate limit: when it ends. */
    readonly until: Date | null = null,
  ) {
    super(code, message);
  }
}

export interface GithubClientOptions {
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
  bin?: string;
  now?: () => number;
}

const FALLBACK_BACKOFF_MS = 5 * 60 * 1000;

/**
 * Reads GitHub through the `gh` CLI, which signs in by itself. The factory never sees a token, and passes none.
 * Everything here is a read, and none of the output is trusted beyond being shown as text.
 */
export class GithubClient {
  private readonly exec: ExecFn;
  private readonly bin: string;
  private readonly now: () => number;

  constructor(private readonly opts: GithubClientOptions = {}) {
    this.exec = opts.exec ?? nodeExec;
    this.bin = opts.bin ?? "gh";
    this.now = opts.now ?? Date.now;
  }

  /** Runs `gh`. Public so other reads (the Changes screen) share the one place that pins `cwd` and the environment. */
  run(args: string[]) {
    // `--repo` always names the repository, so the folder the server runs in must not decide anything.
    return this.exec(this.bin, args, { env: this.opts.env ?? process.env, cwd: tmpdir(), timeoutMs: 30_000 });
  }

  /** Whether `gh` is there and signed in. Only the exit code is used: the text of `gh auth status` names the account. */
  async available(): Promise<{ installed: boolean; signed_in: boolean }> {
    const version = await this.run(["--version"]);
    if (version.code === 127) return { installed: false, signed_in: false };
    const auth = await this.run(["auth", "status"]);
    return { installed: true, signed_in: auth.code === 0 };
  }

  async listRuns(repo: GithubRepo, limit = 50): Promise<CiRun[]> {
    const res = await this.run(["run", "list", "--repo", repoSlug(repo), "--limit", String(Math.min(Math.max(limit, 1), 200)), "--json", FIELDS]);
    if (res.code !== 0) throw await this.classify(res.code, `${res.stderr}\n${res.stdout}`);

    let raw: unknown;
    try {
      raw = JSON.parse(res.stdout);
    } catch {
      throw new GithubError("github-failed", "gh printed a list of runs that is not JSON", "error");
    }
    if (!Array.isArray(raw)) throw new GithubError("github-failed", "gh printed a list of runs in a shape the factory does not know", "error");

    const runs: CiRun[] = [];
    for (const item of raw) {
      const parsed = RawRunSchema.safeParse(item);
      if (!parsed.success) continue; // one odd row must not hide the others
      const r = parsed.data;
      runs.push({
        id: r.databaseId,
        workflow: clip(r.workflowName, 120),
        title: r.displayTitle ? clip(r.displayTitle, 200) : null,
        status: r.status,
        conclusion: r.conclusion || null,
        branch: r.headBranch ? clip(r.headBranch, 200) : null,
        event: clip(r.event, 40),
        created_at: r.createdAt,
        updated_at: r.updatedAt,
        url: runUrl(repo, r.databaseId),
      });
    }
    return runs;
  }

  /** When the core rate limit resets. The endpoint that says so is not itself counted against the limit. */
  private async rateLimitEnds(): Promise<Date> {
    const res = await this.run(["api", "rate_limit", "--jq", ".resources.core.reset"]);
    const epoch = Number(res.stdout.trim());
    return res.code === 0 && Number.isFinite(epoch) && epoch > 0 ? new Date(epoch * 1000) : new Date(this.now() + FALLBACK_BACKOFF_MS);
  }

  /** Turns a failed `gh` call into an error that says why. `what` finishes the sentence "gh could not ...". */
  async classify(code: number, text: string, what = "list the workflow runs"): Promise<GithubError> {
    if (code === 127) return new GithubError("github-unavailable", "gh is not installed, or is not on the PATH of the factory server", "gh-missing");
    if (/rate limit/i.test(text)) {
      const until = await this.rateLimitEnds();
      return new GithubError("github-rate-limited", `GitHub's rate limit is reached until ${until.toISOString()}`, "rate-limited", until);
    }
    if (/gh auth login|not logged in|bad credentials|HTTP 401|authentication/i.test(text)) {
      return new GithubError("github-unavailable", "gh is not signed in. Run `gh auth login`", "signed-out");
    }
    if (/HTTP 404|could not resolve to a repository|not found/i.test(text)) {
      return new GithubError("github-failed", "GitHub says the repository was not found, or this account cannot see it", "not-found");
    }
    return new GithubError("github-failed", `gh could not ${what} (exit ${code})`, "error");
  }
}
