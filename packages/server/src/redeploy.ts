import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Run, runCommand } from "@factory/core";

export type StepId = "check" | "pull" | "install" | "build" | "restart";
export type StepState = "pending" | "running" | "done" | "skipped" | "failed";

export interface RedeployStep {
  id: StepId;
  label: string;
  state: StepState;
  /** The last lines of output, set when a step fails. */
  tail?: string;
}

export interface RedeployJob {
  state: "running" | "failed" | "restarting";
  pull: boolean;
  steps: RedeployStep[];
  /** Why it stopped, when it failed. */
  error?: string;
  startedAt: string;
}

export interface RedeployStatus {
  supported: boolean;
  /** Why it is not supported here, in words for a person. */
  reason?: string;
  root: string | null;
  branch: string | null;
  upstream: string | null;
  runningCommit: string | null;
  headCommit: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  /** Set when asking origin failed, so a stale behind count is not mistaken for a fresh one. */
  fetchError?: string;
  bootId: string;
  job: RedeployJob | null;
}

/** What the restart needs to start the same server again. */
export interface RelaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The server being replaced, which the new one waits for. */
  pid: number;
  port: number;
  logFile: string;
}

export class RedeployRefused extends Error {
  constructor(
    message: string,
    readonly code: "unsupported" | "busy" | "refused",
  ) {
    super(message);
  }
}

export interface RedeployerOptions {
  /** The checkout this server runs from. */
  root: string;
  run?: Run;
  publish?: (job: RedeployJob) => void;
  /** Starts the replacement server, which waits for this one to end. Absent means a restart is not possible here. */
  relaunch?: (spec: RelaunchSpec) => void | Promise<void>;
  /** Where the replacement is told to log, and how it is started. Built by whoever started this server. */
  spec?: () => Omit<RelaunchSpec, "logFile"> & { logDir: string };
  /** Ends this server, once the replacement is waiting. */
  stop?: () => void;
  /** Where the checkout is told to be, for a test that has no real one. */
  supportCheck?: (root: string) => boolean;
  /** Whether node_modules is behind package-lock.json. Defaults to comparing the lockfile with the one npm leaves in node_modules. */
  depsStale?: (root: string) => boolean;
  now?: () => Date;
}

const TIMEOUT = { fetch: 30_000, git: 15_000, install: 10 * 60_000, build: 5 * 60_000 };

/** The checkout a built or sourced server runs from: three folders up from packages/server/src. */
export function findCheckoutRoot(moduleUrl: string): string {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), "../../..");
}

/** A checkout is something that can be pulled, installed and built. The published package has none of these. */
export function isCheckout(root: string): boolean {
  return existsSync(path.join(root, ".git")) && existsSync(path.join(root, "packages", "web", "package.json")) && existsSync(path.join(root, "package-lock.json"));
}

/** npm rewrites node_modules/.package-lock.json on every install, so a lockfile newer than it (or no install at all) means the dependencies are behind. */
export function dependenciesStale(root: string): boolean {
  try {
    return statSync(path.join(root, "package-lock.json")).mtimeMs > statSync(path.join(root, "node_modules", ".package-lock.json")).mtimeMs;
  } catch {
    return true;
  }
}

const lastLines = (text: string, n = 25) => text.trim().split("\n").slice(-n).join("\n");

/**
 * Brings a locally run factory up to date with its checkout and restarts it: optionally fast-forward the checkout, install if node_modules is behind the lockfile,
 * build the web UI, then start the same command again. Every step is a fixed command, so nothing the client sends reaches a shell.
 * A step that fails stops the job before the restart, so the server that is running goes on serving.
 */
export class Redeployer {
  readonly bootId = randomUUID();
  private startCommit: string | null = null;
  private job: RedeployJob | null = null;
  private readonly run: Run;
  private readonly supported: boolean;

  constructor(private readonly opts: RedeployerOptions) {
    this.run = opts.run ?? runCommand;
    this.supported = (opts.supportCheck ?? isCheckout)(opts.root);
  }

  /** Remember what is running now. Called once the server is up, so "running" means what was loaded and not what is on disk later. */
  async init(): Promise<void> {
    if (!this.supported) return;
    this.startCommit = (await this.git(["rev-parse", "HEAD"])).stdout.trim() || null;
  }

  private git(args: string[], timeoutMs = TIMEOUT.git) {
    return this.run("git", args, { cwd: this.opts.root, timeoutMs });
  }

  async status(opts: { refresh?: boolean } = {}): Promise<RedeployStatus> {
    const base = { bootId: this.bootId, job: this.job, runningCommit: this.startCommit };
    if (!this.supported) {
      return {
        ...base,
        supported: false,
        reason: "This factory is not running from a git checkout, so there is nothing here to pull or build. Update the package instead.",
        root: null,
        branch: null,
        upstream: null,
        headCommit: null,
        dirty: false,
        ahead: 0,
        behind: 0,
      };
    }
    let fetchError: string | undefined;
    if (opts.refresh && this.job?.state !== "running") {
      const f = await this.git(["fetch", "--quiet"], TIMEOUT.fetch);
      if (f.code !== 0) fetchError = lastLines(f.stderr || f.stdout, 3) || "git fetch failed";
    }
    const [head, branch, upstream, dirty, counts] = await Promise.all([
      this.git(["rev-parse", "HEAD"]),
      this.git(["symbolic-ref", "--short", "-q", "HEAD"]),
      this.git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]),
      this.git(["status", "--porcelain", "--untracked-files=no"]),
      this.git(["rev-list", "--left-right", "--count", "HEAD...@{u}"]),
    ]);
    const [ahead = 0, behind = 0] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [];
    return {
      ...base,
      supported: true,
      root: this.opts.root,
      branch: branch.code === 0 ? branch.stdout.trim() : null,
      upstream: upstream.code === 0 ? upstream.stdout.trim() : null,
      headCommit: head.stdout.trim() || null,
      dirty: dirty.stdout.trim() !== "",
      ahead,
      behind,
      ...(fetchError ? { fetchError } : {}),
    };
  }

  /** Checks what can be checked up front, then runs the job in the background. Resolves once it has started, and throws RedeployRefused when it cannot. */
  async start(opts: { pull: boolean }): Promise<RedeployJob> {
    if (!this.supported) throw new RedeployRefused("This factory is not running from a git checkout.", "unsupported");
    if (!this.opts.relaunch || !this.opts.spec) throw new RedeployRefused("This server cannot restart itself.", "unsupported");
    if (this.job?.state === "running" || this.job?.state === "restarting") throw new RedeployRefused("A redeploy is already running.", "busy");

    const refusal = await this.preflight(opts.pull);
    if (refusal) throw new RedeployRefused(refusal, "refused");

    const job: RedeployJob = {
      state: "running",
      pull: opts.pull,
      startedAt: (this.opts.now?.() ?? new Date()).toISOString(),
      steps: [
        { id: "check", label: "Check the checkout", state: "pending" },
        { id: "pull", label: "Pull the latest from origin", state: opts.pull ? "pending" : "skipped" },
        { id: "install", label: "Install dependencies", state: "pending" },
        { id: "build", label: "Build the web UI", state: "pending" },
        { id: "restart", label: "Restart the server", state: "pending" },
      ],
    };
    this.job = job;
    this.emit();
    // Not awaited: the caller gets 202 and follows along on the event stream.
    void this.execute(job);
    return job;
  }

  private emit() {
    if (this.job) this.opts.publish?.(structuredClone(this.job));
  }

  private step(job: RedeployJob, id: StepId) {
    return job.steps.find((s) => s.id === id) as RedeployStep;
  }

  private fail(job: RedeployJob, id: StepId, message: string, tail?: string): void {
    const s = this.step(job, id);
    s.state = "failed";
    if (tail) s.tail = tail;
    job.state = "failed";
    job.error = message;
    this.emit();
  }

  private async execute(job: RedeployJob): Promise<void> {
    try {
      const check = this.step(job, "check");
      check.state = "running";
      this.emit();
      const refusal = await this.preflight(job.pull);
      if (refusal) return this.fail(job, "check", refusal);
      check.state = "done";

      if (job.pull) {
        const pull = this.step(job, "pull");
        pull.state = "running";
        this.emit();
        const fetched = await this.git(["fetch", "--quiet"], TIMEOUT.fetch);
        if (fetched.code !== 0) return this.fail(job, "pull", "git fetch failed. Nothing was changed.", lastLines(fetched.stderr || fetched.stdout));
        // The numbers the check used may be from before this fetch, so look again now that they are current.
        const dirty = this.dirtyRefusal(await this.status());
        if (dirty) return this.fail(job, "pull", `${dirty} Nothing was changed.`);
        const merged = await this.git(["merge", "--ff-only", "@{u}"], TIMEOUT.fetch);
        if (merged.code !== 0) return this.fail(job, "pull", "The checkout could not be fast-forwarded. Nothing was changed.", lastLines(merged.stderr || merged.stdout));
        pull.state = "done";
      }

      const install = this.step(job, "install");
      if ((this.opts.depsStale ?? dependenciesStale)(this.opts.root)) {
        install.state = "running";
        this.emit();
        const r = await this.run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: this.opts.root, timeoutMs: TIMEOUT.install });
        if (r.code !== 0) return this.fail(job, "install", "npm ci failed. The running server was not touched.", lastLines(r.stderr || r.stdout));
        install.state = "done";
      } else {
        install.state = "skipped";
      }

      const build = this.step(job, "build");
      build.state = "running";
      this.emit();
      const built = await this.run("npm", ["run", "build"], { cwd: this.opts.root, timeoutMs: TIMEOUT.build });
      if (built.code !== 0) return this.fail(job, "build", "The build failed. The running server was not touched.", lastLines(built.stderr || built.stdout));
      build.state = "done";

      const restart = this.step(job, "restart");
      restart.state = "running";
      job.state = "restarting";
      this.emit();
      const { logDir, ...spec } = (this.opts.spec as NonNullable<RedeployerOptions["spec"]>)();
      const stamp = (this.opts.now?.() ?? new Date()).toISOString().slice(0, 19).replace(/[T:]/g, "-");
      await (this.opts.relaunch as NonNullable<RedeployerOptions["relaunch"]>)({ ...spec, logFile: path.join(logDir, `serve-${stamp}.log`) });
      // Give the event a moment to reach open pages before the stream is closed.
      setTimeout(() => this.opts.stop?.(), 300);
    } catch (err) {
      const running = job.steps.find((s) => s.state === "running");
      this.fail(job, running?.id ?? "check", (err as Error).message);
    }
  }

  /** The reasons not to start. Each says what to do, and none of them changes anything. */
  private async preflight(pull: boolean): Promise<string | null> {
    const s = await this.status();
    if (s.branch === null) return "The checkout is not on a branch, so there is nothing to follow. Check a branch out first.";
    if (!pull) return null;
    if (s.upstream === null) return `Branch ${s.branch} does not track a branch on origin. Turn off "Pull" to rebuild what is checked out.`;
    const dirty = this.dirtyRefusal(s);
    if (dirty) return dirty;
    if (s.ahead > 0 && s.behind > 0) return `Branch ${s.branch} has diverged from ${s.upstream} (${s.ahead} ahead, ${s.behind} behind). Rebase or merge it by hand, or turn off "Pull".`;
    return null;
  }

  /** Uncommitted work is only in the way of a pull that has something to bring. With nothing behind, the pull moves no file. */
  private dirtyRefusal(s: RedeployStatus): string | null {
    if (!s.dirty || s.behind === 0) return null;
    return `The checkout has uncommitted changes and ${s.upstream} has ${s.behind} newer commit${s.behind === 1 ? "" : "s"}, so it is not pulled. Commit or stash them, or turn off "Pull".`;
  }
}
