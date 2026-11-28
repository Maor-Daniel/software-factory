import { type GithubClient, GithubError } from "../activity/github";
import type { CiStateName } from "../activity/service";
import { type GithubRepo, parseGithubRepo, repoSlug } from "../activity/repo";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { listItems, readItemFile, readStageEvents } from "../pipeline/items";
import { listProjects } from "../projects";
import type { Project } from "../schemas";
import { readFiles, readPull, readPulls, readSync, storeFiles, storePulls, writeSync } from "./cache";
import { type PullFile, type PullFiles, type PullRequest, getPullFiles, listPulls } from "./github";
import { type Intent, type ItemForIntent, resolveIntent } from "./intent";

/** `active` is merged and open together, which is what most people want to read. */
export type PullFilter = "all" | "active" | "merged" | "open" | "closed";

/** A pull request with the intent behind it. */
export interface ChangePull extends PullRequest {
  project: string;
  intent: Intent;
}

export interface PullsState {
  state: CiStateName;
  fetched_at: string | null;
  message: string | null;
  backoff_until: string | null;
  /** A fetch is running right now. */
  refreshing: boolean;
}

export interface ProjectChanges {
  name: string;
  /** owner/name, or null when the project's remote is not on github.com. */
  repo: string | null;
  pulls: PullsState;
}

export interface ChangesOverview {
  projects: ProjectChanges[];
  pulls: ChangePull[];
}

export interface ChangeDetail {
  pull: ChangePull;
  files: PullFile[];
  /** Some files or patches are not here. */
  truncated: boolean;
  /** Why the files could not be read just now, when that is so. Files read earlier are still shown. */
  files_error: string | null;
}

export interface ChangesServiceDeps {
  home: FactoryHome;
  github: GithubClient;
  /** Told when the cache changed, so open pages read again. */
  publish?: (event: { type: "changes.updated"; data: { project: string } }) => void;
  now?: () => number;
  /** Asking GitHub again sooner than this is skipped. */
  minIntervalMs?: number;
  /** A cached list older than this is fetched again in the background when somebody looks. */
  staleMs?: number;
}

export const DEFAULT_PULL_LIMIT = 100;
export const MAX_PULL_LIMIT = 200;

const KEEP: Record<PullFilter, (p: PullRequest) => boolean> = {
  all: () => true,
  active: (p) => p.state !== "closed",
  merged: (p) => p.state === "merged",
  open: (p) => p.state === "open",
  closed: (p) => p.state === "closed",
};

/** When a change happened: when it was merged or closed, else when it was opened. */
const happened = (p: PullRequest) => p.merged_at ?? p.closed_at ?? p.created_at;
const byNewest = (a: ChangePull, b: ChangePull) => (happened(a) < happened(b) ? 1 : happened(a) > happened(b) ? -1 : b.number - a.number);

/**
 * The pull requests of each project's repository, with what the factory knows about why each was made.
 * GitHub is asked through the cache, the same way Activity does it: the list opens at once, a refresh starts in the background when it
 * is old, a rate limit is waited out, and nothing runs on a timer. The files of one pull request are read only when it is opened.
 */
export class ChangesService {
  private readonly now: () => number;
  private readonly minIntervalMs: number;
  private readonly staleMs: number;
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly inflightFiles = new Map<string, Promise<PullFiles>>();
  private readonly lastAttempt = new Map<string, number>();

  constructor(private readonly deps: ChangesServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.minIntervalMs = deps.minIntervalMs ?? 30_000;
    this.staleMs = deps.staleMs ?? 120_000;
  }

  private async projects(only?: string): Promise<Project[]> {
    const all = await listProjects(this.deps.home);
    if (only === undefined) return all;
    const found = all.filter((p) => p.name === only);
    if (found.length === 0) throw new FactoryError("project-invalid", `Unknown project: ${only}`);
    return found;
  }

  /** The items of a project that opened a pull request, newest first, with the pull requests their logs name. */
  private async itemsFor(project: string): Promise<(ItemForIntent & { plan: () => Promise<string | null> })[]> {
    const { home } = this.deps;
    const out: (ItemForIntent & { plan: () => Promise<string | null> })[] = [];
    for (const item of await listItems(home, project)) {
      const prs = (await readStageEvents(home, item)).flatMap((e) => (e.type === "stage.status" && e.pr ? [e.pr] : []));
      if (prs.length > 0) out.push({ id: item.id, title: item.title, idea: item.idea, prs, plan: () => readItemFile(home, item, "plan.md") });
    }
    return out;
  }

  // ---- reading ----------------------------------------------------------------------------------------------------------------

  async overview(opts: { project?: string; state?: PullFilter; limit?: number } = {}): Promise<ChangesOverview> {
    const keep = KEEP[opts.state ?? "all"];
    const limit = Math.min(Math.max(opts.limit ?? DEFAULT_PULL_LIMIT, 1), MAX_PULL_LIMIT);
    const projects: ProjectChanges[] = [];
    const pulls: ChangePull[] = [];
    for (const project of await this.projects(opts.project)) {
      const repo = parseGithubRepo(project.remote);
      const read = await this.pullsState(repo);
      projects.push({ name: project.name, repo: repo ? repoSlug(repo) : null, pulls: read.state });
      if (!repo) continue;
      this.refreshInBackground(project.name, repo, read.sync);
      const items = await this.itemsFor(project.name);
      for (const p of read.pulls.filter(keep)) pulls.push({ ...p, project: project.name, intent: resolveIntent(repo, p, items) });
    }
    return { projects, pulls: pulls.sort(byNewest).slice(0, limit) };
  }

  /** One pull request with its files, read from GitHub the first time it is opened and kept after that. */
  async detail(project: string, number: number): Promise<ChangeDetail> {
    const { home } = this.deps;
    const [found] = await this.projects(project);
    const repo = found ? parseGithubRepo(found.remote) : null;
    if (!found || !repo) throw new FactoryError("pull-not-found", "This project's remote is not on github.com, so there are no pull requests to show");
    const slug = repoSlug(repo);
    const pull = await readPull(home, slug, number);
    if (!pull) throw new FactoryError("pull-not-found", `No pull request #${number} has been read for ${project} yet`);

    // Only the item that owns this pull request has its plan read.
    const items = await this.itemsFor(project);
    const owner = resolveIntent(repo, pull, items).item_id;
    const plan = owner ? await items.find((i) => i.id === owner)?.plan() : null;
    const intent = resolveIntent(repo, pull, items, () => plan ?? null);

    // A merged or closed pull request does not change, so its files are read once. An open one is read again when it has moved.
    const cached = await readFiles(home, slug, number);
    const usable = cached && (pull.state !== "open" || cached.pull_updated_at === pull.updated_at);
    let files: PullFiles | null = cached?.files ?? null;
    let files_error: string | null = null;
    if (!usable) {
      try {
        files = await this.fetchFiles(repo, pull);
      } catch (err) {
        if (!(err instanceof GithubError)) throw err;
        files_error = err.message;
      }
    }
    return { pull: { ...pull, project, intent }, files: files?.files ?? [], truncated: files?.truncated ?? false, files_error };
  }

  private async pullsState(repo: GithubRepo | null) {
    const empty = (state: CiStateName, message: string | null = null): PullsState => ({ state, fetched_at: null, message, backoff_until: null, refreshing: false });
    if (!repo) return { state: empty("no-github", "This project's remote is not on github.com, so there are no pull requests to show"), pulls: [] as PullRequest[], sync: null };

    const slug = repoSlug(repo);
    const [pulls, sync] = await Promise.all([readPulls(this.deps.home, slug), readSync(this.deps.home, slug)]);
    const waiting = sync?.backoff_until && Date.parse(sync.backoff_until) > this.now();

    let name: CiStateName;
    if (!sync) name = "never";
    else if (waiting) name = "rate-limited";
    else if (sync.error_reason && ["gh-missing", "signed-out", "not-found", "error"].includes(sync.error_reason)) name = sync.error_reason as CiStateName;
    else name = sync.fetched_at && this.now() - Date.parse(sync.fetched_at) < this.staleMs ? "ok" : "stale";

    return {
      state: { state: name, fetched_at: sync?.fetched_at ?? null, message: sync?.error_message ?? null, backoff_until: waiting ? (sync?.backoff_until ?? null) : null, refreshing: this.inflight.has(slug) },
      pulls,
      sync,
    };
  }

  // ---- fetching ---------------------------------------------------------------------------------------------------------------

  private refreshInBackground(name: string, repo: GithubRepo, sync: { fetched_at: string | null } | null): void {
    const fresh = sync?.fetched_at && this.now() - Date.parse(sync.fetched_at) < this.staleMs;
    if (fresh) return;
    void this.refreshRepo(name, repo, false).catch(() => undefined);
  }

  /** Ask GitHub now, for one project or all of them. A rate limit is still respected, and so is the minimum gap unless `force` is set. */
  async refresh(opts: { project?: string; force?: boolean } = {}): Promise<void> {
    for (const project of await this.projects(opts.project)) {
      const repo = parseGithubRepo(project.remote);
      if (repo) await this.refreshRepo(project.name, repo, opts.force ?? false);
    }
  }

  private refreshRepo(name: string, repo: GithubRepo, force: boolean): Promise<void> {
    const slug = repoSlug(repo);
    const running = this.inflight.get(slug);
    if (running) return running;
    const work = this.fetchRepo(name, repo, force).finally(() => {
      this.inflight.delete(slug);
    });
    this.inflight.set(slug, work);
    return work;
  }

  private async fetchRepo(name: string, repo: GithubRepo, force: boolean): Promise<void> {
    const { home, github, publish } = this.deps;
    const slug = repoSlug(repo);
    const now = this.now();
    const sync = await readSync(home, slug);
    if (sync?.backoff_until && Date.parse(sync.backoff_until) > now) return; // GitHub said to wait, whoever asks
    const last = this.lastAttempt.get(slug);
    if (!force && last !== undefined && now - last < this.minIntervalMs) return;
    this.lastAttempt.set(slug, now);

    try {
      await storePulls(home, slug, await listPulls(github, repo));
      await writeSync(home, { repo: slug, fetched_at: new Date(this.now()).toISOString(), error_reason: null, error_message: null, backoff_until: null });
    } catch (err) {
      if (!(err instanceof GithubError)) throw err;
      // What was fetched before stays, so the list does not empty because GitHub is out of reach.
      await writeSync(home, { repo: slug, fetched_at: sync?.fetched_at ?? null, error_reason: err.reason, error_message: err.message, backoff_until: err.until?.toISOString() ?? null });
    }
    publish?.({ type: "changes.updated", data: { project: name } });
  }

  /** Read the files of one pull request, once at a time, and keep them. A rate limit stops every read until it ends. */
  private fetchFiles(repo: GithubRepo, pull: PullRequest): Promise<PullFiles> {
    const { home, github } = this.deps;
    const slug = repoSlug(repo);
    const key = `${slug}#${pull.number}`;
    const running = this.inflightFiles.get(key);
    if (running) return running;

    const work = (async () => {
      const sync = await readSync(home, slug);
      if (sync?.backoff_until && Date.parse(sync.backoff_until) > this.now()) {
        throw new GithubError("github-rate-limited", `GitHub's rate limit is reached until ${sync.backoff_until}`, "rate-limited", new Date(sync.backoff_until));
      }
      try {
        const files = await getPullFiles(github, repo, pull.number);
        await storeFiles(home, slug, pull.number, pull.updated_at, files);
        return files;
      } catch (err) {
        // Only a rate limit is remembered. Any other failure is reported to the one who opened the pull request.
        if (err instanceof GithubError && err.reason === "rate-limited" && err.until) {
          await writeSync(home, { repo: slug, fetched_at: sync?.fetched_at ?? null, error_reason: err.reason, error_message: err.message, backoff_until: err.until.toISOString() });
        }
        throw err;
      }
    })().finally(() => {
      this.inflightFiles.delete(key);
    });
    this.inflightFiles.set(key, work);
    return work;
  }
}
