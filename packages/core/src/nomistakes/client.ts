import { tmpdir } from "node:os";
import path from "node:path";
import { findOnPath } from "../doctor";
import { withoutApiEnv } from "../claude/login";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { type ExecFn, cleanOutput, nodeExec } from "../missions/firstmate/scripts";
import { parseLogs, parseRounds, parseStatus } from "./parse";
import { type GateLog, type GateRound, type GateRun, RUN_ID, STEP_NAME } from "./types";

/** no-mistakes' own state: its config, database, gate repos, worktrees, logs and socket. Machine-local, so never exported. */
export function nmHome(home: FactoryHome): string {
  return home.resolve(".local", "nm-home");
}

/**
 * The environment every no-mistakes call runs in, for the factory and for the workers it starts.
 * Giving the factory its own home keeps its runs and its daemon apart from the user's own use of the tool.
 */
export function gateEnv(home: FactoryHome, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    // Workers and the gate's own agents inherit this, so API billing variables are dropped: the base case is the claude.ai subscription.
    ...withoutApiEnv(base),
    NM_HOME: nmHome(home),
    NO_MISTAKES_TELEMETRY: "off",
    NO_MISTAKES_NO_UPDATE_CHECK: "1",
  };
}

/** The tool puts its daemon socket at `<NM_HOME>/socket`, and macOS refuses socket paths of 104 bytes or more. */
export const SOCKET_PATH_LIMIT = 103;

export function socketPathProblem(home: FactoryHome): string | null {
  const socket = path.join(nmHome(home), "socket");
  return Buffer.byteLength(socket) < SOCKET_PATH_LIMIT
    ? null
    : `${socket} is ${Buffer.byteLength(socket)} bytes long and unix sockets need fewer than ${SOCKET_PATH_LIMIT}. Use a shorter FACTORY_HOME`;
}

export interface NoMistakesOptions {
  home: FactoryHome;
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
  bin?: string;
  timeoutMs?: number;
}

const NOT_FOUND = /not found|no runs?\b/i;

/**
 * Reads runs from no-mistakes. Everything here is inspection: nothing answers a gate, and nothing changes a run.
 * Answers go through the worker that owns the run (see GateService), as docs/adapter-contracts.md section 6 recommends.
 */
/**
 * What `no-mistakes daemon status` says. The real tool exits 0 whether the daemon is up or not and tells which in words:
 * "  ● daemon running (pid 18233)" or "  ○ daemon not running". "not running" has the word "running" in it, so the words are matched as a phrase.
 * Taking the other one for a daemon that is up made the factory skip starting its own, and then `init` installed a launchd agent.
 */
export function daemonIsUp(code: number, stdout: string): boolean {
  return code === 0 && /\bdaemon running\b/i.test(stdout);
}

export class NoMistakesClient {
  readonly env: NodeJS.ProcessEnv;
  private readonly exec: ExecFn;
  private readonly bin: string;
  private readonly timeoutMs: number;
  private daemonSeen: { at: number; up: boolean } | null = null;

  constructor(private readonly opts: NoMistakesOptions) {
    this.env = gateEnv(opts.home, opts.env);
    this.exec = opts.exec ?? nodeExec;
    this.bin = opts.bin ?? "no-mistakes";
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  get home(): string {
    return nmHome(this.opts.home);
  }

  get binary(): string {
    return this.bin;
  }

  /**
   * Runs the tool. Unless a checkout is given, it runs from a neutral folder: asked from inside a git repo, `axi` answers in terms of
   * that repo's checked out branch, and a run of another branch comes back under a different key (see ParsedStatus.otherBranchRun).
   */
  private async run(args: string[], cwd: string = tmpdir()) {
    const res = await this.exec(this.bin, args, { env: this.env, cwd, timeoutMs: this.timeoutMs });
    if (res.code === 127) {
      throw new FactoryError("gate-unavailable", "no-mistakes is not installed, or is not on the PATH of the factory server");
    }
    return res;
  }

  /** The installed version, or null when the tool is not there. */
  async version(): Promise<string | null> {
    const found = await findOnPath(this.bin, this.env.PATH ?? "");
    if (!found) return null;
    const res = await this.exec(found, ["--version"], { env: this.env, timeoutMs: 10_000 });
    return res.code === 0 ? (/v?\d+\.\d+\.\d+\S*/.exec(res.stdout)?.[0] ?? res.stdout.trim()) : null;
  }

  /** Whether the factory's daemon is up. Remembered for a few seconds, because a page can ask several times at once. */
  async daemonRunning(fresh = false): Promise<boolean> {
    const now = Date.now();
    if (!fresh && this.daemonSeen && now - this.daemonSeen.at < 3000) return this.daemonSeen.up;
    const res = await this.run(["daemon", "status"]);
    const up = daemonIsUp(res.code, res.stdout);
    this.daemonSeen = { at: now, up };
    return up;
  }

  /** Asks the daemon to stop. It refuses while runs are active unless `force` is set. */
  async stopDaemon(force = false): Promise<{ stopped: boolean; message: string }> {
    const res = await this.run(["daemon", "stop", ...(force ? ["--force"] : [])]);
    this.daemonSeen = null;
    return { stopped: res.code === 0, message: cleanOutput(`${res.stdout}\n${res.stderr}`) };
  }

  /**
   * Registers a checkout with the gate. That adds a `no-mistakes` remote to the checkout, so it is only ever run in the factory's own
   * clone and never in the user's checkout. The tool's own install of its skill into the user's skill folders is switched off.
   */
  async init(checkout: string): Promise<void> {
    const res = await this.run(["init", "--skip-user-skill"], checkout);
    if (res.code !== 0) throw new FactoryError("gate-failed", `no-mistakes init failed: ${cleanOutput(`${res.stderr}\n${res.stdout}`)}`);
  }

  /**
   * Commands that need the daemon start one themselves when it is down, and on macOS that installs a launchd agent.
   * The factory runs its own daemon instead, so it never lets a read reach the tool while that daemon is down.
   */
  private async requireDaemon(): Promise<void> {
    if (!(await this.daemonRunning())) {
      throw new FactoryError("gate-unavailable", "The no-mistakes daemon is not running, so the gate cannot be read. The factory starts it when a build for a gated project is dispatched, or run `factory gate daemon start`");
    }
  }

  /**
   * A run by id, or the newest run of the branch checked out in `cwd`. Null when there is no such run.
   * A failed run exits non-zero but still prints its run, so the output is read whatever the exit code was.
   */
  async status(target: { run: string } | { cwd: string }): Promise<GateRun | null> {
    await this.requireDaemon();
    const byId = "run" in target;
    if (byId && !RUN_ID.test(target.run)) throw new FactoryError("gate-failed", "That is not a no-mistakes run id");
    const res = byId ? await this.run(["axi", "status", "--run", target.run]) : await this.run(["axi", "status"], target.cwd);
    if (res.stdout.trim() === "") {
      throw new FactoryError("gate-failed", `no-mistakes printed nothing (exit ${res.code}) ${res.stderr.trim().split("\n").pop() ?? ""}`.trim());
    }
    const { run, otherBranchRun, error } = parseStatus(res.stdout);
    if (run) return run;
    // By id, a run reported under another branch is still the run that was asked for. By checkout, it is somebody else's.
    if (otherBranchRun) return byId && otherBranchRun.id === target.run ? otherBranchRun : null;
    if (error && NOT_FOUND.test(error)) return null;
    throw new FactoryError("gate-failed", error ?? "no-mistakes did not describe a run");
  }

  async rounds(run: string, step: string): Promise<GateRound[]> {
    this.checkTarget(run, step);
    await this.requireDaemon();
    const res = await this.run(["axi", "rounds", "--step", step, "--run", run, "--json"]);
    return parseRounds(res.stdout);
  }

  async logs(run: string, step: string): Promise<GateLog> {
    this.checkTarget(run, step);
    await this.requireDaemon();
    const res = await this.run(["axi", "logs", "--step", step, "--run", run]);
    return parseLogs(res.stdout, step);
  }

  private checkTarget(run: string, step: string): void {
    if (!RUN_ID.test(run)) throw new FactoryError("gate-failed", "That is not a no-mistakes run id");
    if (!STEP_NAME.test(step)) throw new FactoryError("gate-failed", "That is not a no-mistakes step name");
  }
}
