import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { listItems, readStageEvents, readStagesConfig } from "../pipeline/items";
import type { StageEvent } from "../pipeline/types";
import { listProjects } from "../projects";
import type { Project } from "../schemas";
import { readRuns, readSync, storeRuns, writeSync } from "./cache";
import { type CiRun, GithubClient, GithubError } from "./github";
import { type GithubRepo, parseGithubRepo, pullUrl, repoSlug } from "./repo";

export type ActivitySource = "ci" | "factory";
export type Tone = "success" | "failure" | "warning" | "info" | "neutral";

/** One line of the timeline: something GitHub ran, or something the factory did. */
export interface ActivityEvent {
  id: string;
  ts: string;
  source: ActivitySource;
  project: string;
  kind: string;
  title: string;
  /** Text GitHub or the factory wrote. Shown as text, never as markup. */
  detail: string | null;
  tone: Tone;
  /** An address on github.com for this repository, built by the factory. */
  url: string | null;
  item: string | null;
  item_title: string | null;
}

export type CiStateName = "no-github" | "never" | "ok" | "stale" | "rate-limited" | "signed-out" | "gh-missing" | "not-found" | "error";

export interface LatestRun {
  workflow: string;
  status: string;
  conclusion: string | null;
  branch: string | null;
  url: string;
  at: string;
}

export interface CiState {
  state: CiStateName;
  fetched_at: string | null;
  message: string | null;
  backoff_until: string | null;
  /** A fetch is running right now. */
  refreshing: boolean;
  /** The newest run of each workflow. */
  latest: LatestRun[];
}

export interface ProjectActivity {
  name: string;
  /** owner/name, or null when the project's remote is not on github.com. */
  repo: string | null;
  ci: CiState;
}

export interface ActivityOverview {
  projects: ProjectActivity[];
  events: ActivityEvent[];
}

export interface ActivityServiceDeps {
  home: FactoryHome;
  github: GithubClient;
  /** Told when the cache changed, so open pages read again. */
  publish?: (event: { type: "activity.updated"; data: { project: string } }) => void;
  now?: () => number;
  /** Asking GitHub again sooner than this is skipped. */
  minIntervalMs?: number;
  /** Cached runs older than this are fetched again in the background when somebody looks. */
  staleMs?: number;
}

export const DEFAULT_LIMIT = 200;
export const MAX_LIMIT = 500;

// ---- turning facts into events ----------------------------------------------------------------------------------------------

const CI_TONE: Record<string, Tone> = {
  success: "success",
  failure: "failure",
  timed_out: "failure",
  startup_failure: "failure",
  cancelled: "neutral",
  skipped: "neutral",
  neutral: "neutral",
  stale: "neutral",
  action_required: "warning",
};

const CI_PHRASE: Record<string, string> = {
  success: "passed",
  failure: "failed",
  timed_out: "timed out",
  startup_failure: "could not start",
  cancelled: "was cancelled",
  skipped: "was skipped",
  neutral: "finished",
  stale: "went stale",
  action_required: "needs action",
};

export function ciEvent(project: string, run: CiRun): ActivityEvent {
  const done = run.status === "completed";
  const key = run.conclusion ?? "";
  const workflow = run.workflow || "Workflow";
  const phrase = done ? (CI_PHRASE[key] ?? (key ? key.replace(/_/g, " ") : "finished")) : run.status === "queued" ? "is queued" : "is running";
  return {
    id: `ci:${run.id}`,
    // A finished run is placed when it finished, and one that is still going when it started.
    ts: done ? run.updated_at : run.created_at,
    source: "ci",
    project,
    kind: "ci.run",
    title: `${workflow} ${phrase}`,
    detail: [run.branch ?? "no branch", run.event, run.title].filter((x): x is string => !!x && x !== "").join(" · "),
    tone: done ? (CI_TONE[key] ?? "neutral") : "info",
    url: run.url,
    item: null,
    item_title: null,
  };
}

const STATUS_PHRASE = { pending: "reset", "awaiting-approval": "needs approval", running: "started", "needs-human": "needs you", done: "done", failed: "failed" } as const;
const STATUS_TONE: Record<keyof typeof STATUS_PHRASE, Tone> = {
  pending: "neutral",
  "awaiting-approval": "warning",
  running: "info",
  "needs-human": "warning",
  done: "success",
  failed: "failure",
};
const DECISION_TONE: Record<string, Tone> = { approved: "success", rejected: "failure", reopened: "info" };

/** Only a pull request of this project's own repository is ever linked. */
function safePr(repo: GithubRepo | null, pr: string | undefined): string | null {
  if (!repo || !pr) return null;
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(pr);
  return m && m[1] === repo.owner && m[2] === repo.name ? pullUrl(repo, Number(m[3])) : null;
}

export function factoryEvents(
  project: string,
  repo: GithubRepo | null,
  item: { id: string; title: string; created_at: string },
  events: StageEvent[],
  titles: Record<string, string>,
): ActivityEvent[] {
  const base = { source: "factory" as const, project, item: item.id, item_title: item.title };
  const out: ActivityEvent[] = [
    // Ids decide the order of events that happened in the same second, so they follow the item's own log: the oldest sorts first, and "0-" sorts before any number.
    { ...base, id: `item:${item.id}:0-created`, ts: item.created_at, kind: "item.created", title: "Item created", detail: item.title, tone: "neutral", url: null },
  ];
  events.forEach((e, i) => {
    const id = `item:${item.id}:${String(i).padStart(6, "0")}`;
    const stage = e.type === "note" || e.type === "round.started" ? "" : (titles[e.stage] ?? e.stage);
    if (e.type === "stage.status") {
      out.push({ ...base, id, ts: e.ts, kind: `stage.${e.status}`, title: `${stage} ${STATUS_PHRASE[e.status]}`, detail: e.detail ?? null, tone: STATUS_TONE[e.status], url: safePr(repo, e.pr) });
    } else if (e.type === "approval") {
      out.push({ ...base, id, ts: e.ts, kind: `approval.${e.decision}`, title: `${stage} ${e.decision}`, detail: e.reason ?? null, tone: DECISION_TONE[e.decision] ?? "neutral", url: null });
    } else if (e.type === "round.started") {
      out.push({ ...base, id, ts: e.ts, kind: "round.started", title: `Round ${e.round} started`, detail: "Changes were asked for after the PR", tone: "info", url: null });
    } else {
      out.push({ ...base, id, ts: e.ts, kind: "note", title: "Note", detail: e.text, tone: "neutral", url: null });
    }
  });
  return out;
}

const byNewest = (a: ActivityEvent, b: ActivityEvent) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : a.id < b.id ? 1 : -1);

// ---- the service -------------------------------------------------------------------------------------------------------------

/**
 * One timeline per repository that merges what GitHub Actions ran with what the factory did.
 * GitHub is asked through the cache: a page that is open triggers a refresh when the cache is old, and a rate limit is waited out.
 * Nothing runs on a timer, so GitHub is not asked while nobody is looking.
 */
export class ActivityService {
  private readonly now: () => number;
  private readonly minIntervalMs: number;
  private readonly staleMs: number;
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly lastAttempt = new Map<string, number>();

  constructor(private readonly deps: ActivityServiceDeps) {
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

  // ---- reading ----------------------------------------------------------------------------------------------------------------

  async overview(opts: { project?: string; source?: ActivitySource | "all"; limit?: number } = {}): Promise<ActivityOverview> {
    const source = opts.source ?? "all";
    const limit = Math.min(Math.max(opts.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
    const { home } = this.deps;
    const titles = Object.fromEntries((await readStagesConfig(home)).stages.map((s) => [s.id, s.title]));

    const projects: ProjectActivity[] = [];
    const events: ActivityEvent[] = [];
    for (const project of await this.projects(opts.project)) {
      const repo = parseGithubRepo(project.remote);
      const ci = await this.ciState(repo);
      projects.push({ name: project.name, repo: repo ? repoSlug(repo) : null, ci: ci.state });

      if (repo && source !== "factory") {
        for (const run of ci.runs) events.push(ciEvent(project.name, run));
        this.refreshInBackground(project.name, repo, ci.sync);
      }
      if (source !== "ci") {
        for (const item of await listItems(home, project.name)) events.push(...factoryEvents(project.name, repo, item, await readStageEvents(home, item), titles));
      }
    }
    return { projects, events: events.sort(byNewest).slice(0, limit) };
  }

  private async ciState(repo: GithubRepo | null) {
    const empty = (state: CiStateName, message: string | null = null): CiState => ({ state, fetched_at: null, message, backoff_until: null, refreshing: false, latest: [] });
    if (!repo) return { state: empty("no-github", "This project's remote is not on github.com, so there are no workflow runs to show"), runs: [] as CiRun[], sync: null };

    const slug = repoSlug(repo);
    const [runs, sync] = await Promise.all([readRuns(this.deps.home, slug), readSync(this.deps.home, slug)]);
    const refreshing = this.inflight.has(slug);
    const waiting = sync?.backoff_until && Date.parse(sync.backoff_until) > this.now();

    let name: CiStateName;
    if (!sync) name = "never";
    else if (waiting) name = "rate-limited";
    else if (sync.error_reason && ["gh-missing", "signed-out", "not-found", "error"].includes(sync.error_reason)) name = sync.error_reason as CiStateName;
    else name = sync.fetched_at && this.now() - Date.parse(sync.fetched_at) < this.staleMs ? "ok" : "stale";

    const latest = new Map<string, CiRun>();
    for (const run of runs) if (!latest.has(run.workflow)) latest.set(run.workflow, run); // runs come newest first
    return {
      state: {
        state: name,
        fetched_at: sync?.fetched_at ?? null,
        message: sync?.error_message ?? null,
        backoff_until: waiting ? (sync?.backoff_until ?? null) : null,
        refreshing,
        latest: [...latest.values()]
          .map((r) => ({ workflow: r.workflow, status: r.status, conclusion: r.conclusion, branch: r.branch, url: r.url, at: r.status === "completed" ? r.updated_at : r.created_at }))
          .sort((a, b) => a.workflow.localeCompare(b.workflow)),
      },
      runs,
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
      await storeRuns(home, slug, await github.listRuns(repo));
      await writeSync(home, { repo: slug, fetched_at: new Date(this.now()).toISOString(), error_reason: null, error_message: null, backoff_until: null });
    } catch (err) {
      if (!(err instanceof GithubError)) throw err;
      // What was fetched before stays, so the timeline does not empty because GitHub is out of reach.
      await writeSync(home, { repo: slug, fetched_at: sync?.fetched_at ?? null, error_reason: err.reason, error_message: err.message, backoff_until: err.until?.toISOString() ?? null });
    }
    publish?.({ type: "activity.updated", data: { project: name } });
  }
}
