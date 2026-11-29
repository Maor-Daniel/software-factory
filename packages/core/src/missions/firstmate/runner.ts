import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { claudeFirstRunDone } from "../../claude/firstrun";
import { ClaudeLoginReader, KEEP_API_ENV, apiEnvPresent } from "../../claude/login";
import { trustClaudeFolders } from "../../claude/trust";
import { findOnPath } from "../../doctor";
import { FactoryError } from "../../errors";
import type { FactoryHome } from "../../home";
import { getLocalPaths } from "../../projects";
import { coalesced, serial } from "../../queue";
import type { Project } from "../../schemas";
import { readSettings } from "../../settings";
import { gateEnv } from "../../nomistakes/client";
import type { DispatchRequest, DispatchResult, GatePrep, MissionRunner, PreflightCheck, ScreenKey } from "../types";
import { type Board, findBoard } from "./board";
import { FirstMatePrimary, PRIMARY_SESSION, keepBacklogManual } from "./primary";
import { type ExecFn, FirstmateScripts, nodeExec } from "./scripts";
import type { FleetSnapshot } from "./snapshot";

/** The firstmate commit the contract in docs/adapter-contracts.md was verified against. */
export const FIRSTMATE_PINNED = "2f000eb4";
export const FIRSTMATE_REPO = "https://github.com/kunchenguid/firstmate";

/** Does this commit id start with the verified one? */
export function isVerifiedCommit(sha: string, pinned: string = FIRSTMATE_PINNED): boolean {
  return sha.trim() !== "" && sha.trim().startsWith(pinned);
}

/** Where firstmate's code lives: $FACTORY_FIRSTMATE_DIR, else FACTORY_HOME/.tools/firstmate (never exported). */
export function firstmateRoot(home: FactoryHome, env: NodeJS.ProcessEnv = process.env): string {
  return env.FACTORY_FIRSTMATE_DIR ? path.resolve(env.FACTORY_FIRSTMATE_DIR) : home.resolve(".tools", "firstmate");
}

/** firstmate's operational home (state, data, config, project clones). Machine-local: it holds verbatim worker output. */
export function firstmateHome(home: FactoryHome): string {
  return home.resolve(".local", "fm-home");
}

/** The clone workers branch from. Machine-local, and never the user's own checkout. */
export function projectCloneDir(home: FactoryHome, project: string): string {
  return path.join(firstmateHome(home), "projects", project);
}

/** Short on purpose: tmux socket paths are limited to about 100 bytes. */
export function tmuxDir(home: FactoryHome): string {
  return path.join("/tmp", `sf-tmux-${createHash("sha256").update(home.root).digest("hex").slice(0, 8)}`);
}

/**
 * The environment every firstmate call runs in.
 * It gets its own FM_HOME and its own tmux server, and never inherits $TMUX, so it cannot attach to the user's own tmux.
 */
export function missionEnv(home: FactoryHome, base: NodeJS.ProcessEnv = process.env, tmux: string = tmuxDir(home)): NodeJS.ProcessEnv {
  // Workers inherit this, so the no-mistakes they run uses the factory's own home and daemon (see nomistakes/client.ts).
  const env: NodeJS.ProcessEnv = {
    ...gateEnv(home, base),
    FM_HOME: firstmateHome(home),
    TMUX_TMPDIR: tmux,
  };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
}

const MODE_ARG = { "no-mistakes": "no-mistakes", "direct-pr": "direct-PR", "local-only": "local-only" } as const;

/** Set to 1 to skip the check that Claude Code has finished its first-run setup, for a setup the factory cannot see. */
export const SKIP_FIRST_RUN_CHECK = "FACTORY_SKIP_CLAUDE_FIRST_RUN";

const TASK_ID = /^[a-z0-9][a-z0-9-]{1,60}$/;

/** Replace the two placeholders firstmate's brief scaffold leaves, by position so the filled text is never re-scanned. */
export function fillBrief(brief: string, taskText: string, specText: string): string {
  const t = brief.indexOf("{TASK}");
  const s = brief.indexOf("{FIRSTMATE_SPEC}");
  if (t === -1 || s === -1) {
    throw new FactoryError("mission-failed", "firstmate's brief template no longer has the {TASK} and {FIRSTMATE_SPEC} placeholders");
  }
  const parts = [
    { at: t, len: "{TASK}".length, text: taskText },
    { at: s, len: "{FIRSTMATE_SPEC}".length, text: specText },
  ].sort((a, b) => a.at - b.at);
  let out = "";
  let pos = 0;
  for (const p of parts) {
    out += brief.slice(pos, p.at) + p.text;
    pos = p.at + p.len;
  }
  return out + brief.slice(pos);
}

export interface RunnerOptions {
  home: FactoryHome;
  /** Defaults to firstmateRoot(home). */
  root?: string;
  exec?: ExecFn;
  /** Base environment, for tests. */
  env?: NodeJS.ProcessEnv;
  /** Where the tmux server's socket lives. Defaults to a short folder under /tmp. Tests point it into their own temp folder. */
  tmuxDir?: string;
  /** The firstmate commit the contract was verified against. Defaults to FIRSTMATE_PINNED. */
  pinned?: string;
  sleep?: (ms: number) => Promise<void>;
  /** Gets the review gate ready before a build starts. Without it, builds start with no gate preparation. */
  gate?: GatePrep;
  /** Reads whether Claude Code is signed in to the subscription. Tests replace it. */
  login?: ClaudeLoginReader;
}

/** Runs missions by acting as firstmate's "first mate": the factory calls its helper scripts itself, with no primary agent. */
export class FirstmateRunner implements MissionRunner {
  readonly root: string;
  readonly fmHome: string;
  readonly scripts: FirstmateScripts;
  /** A real first mate, for when the settings say it supervises the crew. */
  readonly primary: FirstMatePrimary;
  private readonly exec: ExecFn;
  private readonly env: NodeJS.ProcessEnv;
  private readonly tmux: string;
  private readonly pinned: string;
  private readonly home: FactoryHome;
  private readonly gate: GatePrep | undefined;
  private readonly login: ClaudeLoginReader;
  private readonly baseEnv: NodeJS.ProcessEnv;

  constructor(opts: RunnerOptions) {
    this.home = opts.home;
    this.root = opts.root ?? firstmateRoot(opts.home, opts.env);
    this.fmHome = firstmateHome(opts.home);
    this.exec = opts.exec ?? nodeExec;
    this.tmux = opts.tmuxDir ?? tmuxDir(opts.home);
    this.pinned = opts.pinned ?? FIRSTMATE_PINNED;
    this.gate = opts.gate;
    this.baseEnv = opts.env ?? process.env;
    this.env = missionEnv(opts.home, opts.env, this.tmux);
    this.login = opts.login ?? new ClaudeLoginReader({ env: this.baseEnv, exec: this.exec });
    this.scripts = new FirstmateScripts(this.root, this.env, this.exec, opts.sleep);
    this.primary = new FirstMatePrimary({ root: this.root, fmHome: this.fmHome, tmuxDir: this.tmux, env: this.env, exec: this.exec, scripts: this.scripts, sleep: opts.sleep });
  }

  /** What has to be true before a mission can start. A failing required check blocks dispatch. */
  async preflight(): Promise<PreflightCheck[]> {
    const path_ = this.env.PATH ?? "";
    const checks: PreflightCheck[] = [];
    const need = async (bin: string, hint: string, required = true) => {
      const found = await findOnPath(bin, path_);
      checks.push({ id: bin, ok: found !== null, required, detail: found ? `${bin} found` : `${bin} not found. ${hint}` });
    };

    let cloned = false;
    try {
      cloned = (await stat(this.scripts.script("fm-spawn.sh"))).isFile();
    } catch {
      // not cloned
    }
    checks.push({
      id: "firstmate",
      ok: cloned,
      required: true,
      detail: cloned ? `firstmate found at ${this.root}` : `firstmate is not at ${this.root}. Run \`factory missions setup\``,
    });
    if (cloned && (await stat(path.join(this.root, ".git")).then(() => true, () => false))) {
      // The contract was verified against one commit. A clone at another commit is allowed but called out.
      const head = await this.exec("git", ["-C", this.root, "rev-parse", "HEAD"], { env: this.env, timeoutMs: 10_000 });
      if (head.code === 0) {
        const sha = head.stdout.trim();
        const ok = isVerifiedCommit(sha, this.pinned);
        checks.push({
          id: "firstmate-version",
          ok,
          required: false,
          detail: ok
            ? `firstmate is at the verified commit ${this.pinned}`
            : `firstmate is at ${sha.slice(0, 8)}, but the adapter was verified against ${this.pinned}. Behaviour may differ`,
        });
      }
    }
    await need("tmux", "Install it, for example `brew install tmux`");
    await need("treehouse", "Install it with `go install github.com/kunchenguid/treehouse/v3@latest`");
    await need("jq", "Install it, for example `brew install jq`");
    await need("git", "Install git");

    const settings = await readSettings(this.home);
    const harness = settings.missions.harness;
    if (/\s/.test(harness)) {
      checks.push({ id: "harness", ok: true, required: false, detail: "A custom launch command is configured as the worker harness" });
    } else {
      await need(harness, `Install the ${harness} CLI`);
      if (harness === "claude" && (await findOnPath(harness, path_))) checks.push(...(await this.claudeAccountChecks()));
      checks.push({
        id: "real-workers",
        ok: settings.missions.real_workers_confirmed,
        required: true,
        detail: settings.missions.real_workers_confirmed
          ? "Real workers are enabled"
          : "Real workers are not enabled yet. They edit trust entries in ~/.claude.json and run unattended, so they need your explicit OK",
      });
    }
    if (settings.missions.supervision === "first-mate") checks.push(...(await this.firstMateChecks()));
    if (this.gate) checks.push(...(await this.gate.preflight()));
    return checks;
  }

  /**
   * What the first mate needs on top of what workers need: Claude Code itself, signed in, and firstmate's inbox scripts.
   * It can be asked for before the first mate is turned on, because turning it on has to be refused while these fail, and the preflight only lists them once it is on.
   */
  async firstMateChecks(): Promise<PreflightCheck[]> {
    const path_ = this.env.PATH ?? "";
    const harness = (await readSettings(this.home)).missions.harness;
    const checks: PreflightCheck[] = [];
    const claude = await findOnPath("claude", path_);
    checks.push({ id: "first-mate-claude", ok: claude !== null, required: true, detail: claude ? "claude found for the first mate" : "claude not found. The first mate is a Claude Code session. Install the claude CLI" });
    const scripts = ["fm-inbox.sh", "fm-session-start.sh"];
    const missing: string[] = [];
    for (const name of scripts) if (!(await stat(this.scripts.script(name)).then((s) => s.isFile(), () => false))) missing.push(name);
    checks.push({
      id: "first-mate-scripts",
      ok: missing.length === 0,
      required: true,
      detail: missing.length === 0 ? "firstmate has the scripts a first mate needs" : `firstmate is missing ${missing.join(", ")}. Run \`factory missions setup\``,
    });
    // Workers with another harness would not have asked about the Claude account, and the first mate always runs on it.
    if (claude !== null && harness !== "claude") checks.push(...(await this.claudeAccountChecks()));
    return checks;
  }

  /**
   * The base case is Claude Code on the user's claude.ai subscription. A worker that is not signed in would stop at a sign-in prompt in its
   * terminal, so that blocks. A sign-in that is not the subscription, or an API key in the environment, only warns.
   */
  private async claudeAccountChecks(): Promise<PreflightCheck[]> {
    const checks: PreflightCheck[] = [];
    const login = await this.login.read();
    checks.push({
      id: "claude-login",
      ok: login.subscription,
      required: !login.logged_in,
      detail: login.subscription
        ? `Claude Code is signed in to the claude.ai subscription${login.plan ? ` (${login.plan})` : ""}`
        : (login.problem ?? "Claude Code is not signed in to the claude.ai subscription"),
    });
    // The command line Claude Code may never have been opened by hand, even when it is signed in. Its first screen then waits for a person.
    const skipped = this.baseEnv[SKIP_FIRST_RUN_CHECK] === "1";
    const firstRun = skipped || (await claudeFirstRunDone(this.baseEnv));
    checks.push({
      id: "claude-first-run",
      ok: firstRun,
      required: true,
      detail: firstRun
        ? skipped
          ? `The check that Claude Code has finished its first-run setup is switched off by ${SKIP_FIRST_RUN_CHECK}=1`
          : "Claude Code has finished its first-run setup"
        : `Claude Code does not record that it has finished its first-run setup, so a worker would stop at its welcome screen and wait for someone to answer it. Run \`claude\` once in a terminal, answer its prompts and exit it. If it is set up already, ${SKIP_FIRST_RUN_CHECK}=1 skips this check`,
    });
    const names = apiEnvPresent(this.baseEnv);
    if (names.length > 0) {
      const kept = this.baseEnv[KEEP_API_ENV] === "1";
      checks.push({
        id: "claude-api-env",
        ok: !kept,
        required: false,
        detail: kept
          ? `${names.join(", ")} is set and ${KEEP_API_ENV}=1 keeps it, so workers and the gate may bill an API account instead of the subscription`
          : `${names.join(", ")} is set in the factory's environment. The factory removes it from workers and the gate, so they use the subscription`,
      });
    }
    return checks;
  }

  /** Create firstmate's directories and switches. Safe to run before every dispatch. */
  private async prepareHome(): Promise<void> {
    for (const dir of ["state", "data", "config", "projects"]) await mkdir(path.join(this.fmHome, dir), { recursive: true });
    await mkdir(this.tmux, { recursive: true, mode: 0o700 });
    // config/fleet-ledger is a presence flag that turns the ledger on.
    await writeFile(path.join(this.fmHome, "config", "fleet-ledger"), "");
    await keepBacklogManual(this.fmHome);
  }

  /**
   * firstmate reads this file once per spawn, and every worker, scout or build, gets the configured mode (bypass = no file).
   * A scout is not left out of "auto": with no file it starts in Bypass Permissions mode, which stops at a one-time acceptance prompt that nobody is there to answer.
   * Callers hold the spawn lock, so another dispatch cannot change the file between this write and the spawn that reads it.
   */
  private async setPermissionMode(mode: "auto" | "skip-permissions"): Promise<void> {
    const modeFile = path.join(this.fmHome, "config", "claude-permission-mode");
    if (mode === "auto") await writeFile(modeFile, "auto\n");
    else await rm(modeFile, { force: true });
  }

  /**
   * Workers branch from a clone kept in firstmate's home, never from the user's own checkout.
   * Creating it is serialised per project, so two dispatches at once cannot both try to clone, and a failed clone leaves nothing behind.
   */
  /** Makes the clone workers branch from when it is not there yet, and says where it is. Setting the gate up asks for it before any build. */
  prepareClone(project: Project): Promise<string> {
    return this.ensureProjectClone(project);
  }

  private ensureProjectClone(project: Project): Promise<string> {
    return serial(`${this.fmHome}\0clone\0${project.name}`, async () => {
      const checkout = (await getLocalPaths(this.home))[project.name];
      if (!checkout) throw new FactoryError("project-invalid", `${project.name} has no checkout on this machine`);
      const dest = projectCloneDir(this.home, project.name);
      if (await stat(path.join(dest, ".git")).then(() => true, () => false)) return dest;

      // Only ever remove what this call created. Something already at `dest` that is not a git checkout is left alone.
      const existing = await stat(dest).catch(() => null);
      if (existing && !existing.isDirectory()) {
        throw new FactoryError("mission-failed", `${dest} is in the way and is not a folder, so ${project.name} cannot be cloned there`);
      }
      if (existing && (await readdir(dest)).length > 0) {
        throw new FactoryError(
          "mission-failed",
          `${dest} has files in it but is not a git checkout. Move or remove it so the factory can clone ${project.name} there`,
        );
      }

      const git = async (args: string[], cwd?: string) => {
        const res = await this.exec("git", args, { env: this.env, cwd, timeoutMs: 120_000 });
        if (res.code !== 0) throw new FactoryError("mission-failed", `git ${args[0]} failed: ${res.stderr.trim().split("\n").pop() ?? ""}`);
      };
      try {
        await git(["clone", "--no-hardlinks", "--", checkout, dest]);
        await git(["remote", "set-url", "origin", project.remote], dest);
      } catch (err) {
        if (existing) {
          // An empty folder that was there before stays. Only what the clone put in it goes.
          for (const name of await readdir(dest).catch(() => [] as string[])) await rm(path.join(dest, name), { recursive: true, force: true });
        } else {
          await rm(dest, { recursive: true, force: true });
        }
        throw err;
      }
      return dest;
    });
  }

  async dispatch(req: DispatchRequest): Promise<DispatchResult> {
    if (!TASK_ID.test(req.task)) throw new FactoryError("mission-failed", `Invalid task id: ${req.task}`);

    const settings = await readSettings(this.home);
    const harness = settings.missions.harness;
    if (!/\s/.test(harness) && !settings.missions.real_workers_confirmed) {
      throw new FactoryError(
        "missions-not-confirmed",
        "Real workers are not enabled. They edit trust entries in ~/.claude.json and run unattended. Turn them on by acknowledging the warning with Review and enable on the Pipeline page, or run `factory missions enable-real-workers --yes`",
      );
    }
    const blocking = (await this.preflight()).filter((c) => c.required && !c.ok);
    if (blocking.length > 0) {
      throw new FactoryError("missions-unavailable", `Missions cannot start: ${blocking.map((c) => c.detail).join("; ")}`);
    }

    await this.prepareHome();
    await this.clearStrayWindow(req.task);
    // Firstmate starts every worker with --add-dir on its inbox and data folders. Claude Code asks about each one every session unless a parent is trusted.
    if (!/\s/.test(harness)) await trustClaudeFolders([path.join(this.fmHome, "state"), path.join(this.fmHome, "data")], this.baseEnv);
    const projectDir = await this.ensureProjectClone(req.project);
    if (req.role === "build") await this.gate?.ensure(req.project, projectDir);
    const base = ["--base-branch", req.project.default_branch];

    // Noted before fm-brief scaffolds the folder, so a failed spawn only clears a folder this call made.
    const taskDir = path.join(this.fmHome, "data", req.task);
    const taskDirExisted = await stat(taskDir).then(() => true, () => false);

    await this.scripts.brief(
      req.role === "plan"
        ? [req.task, req.project.name, "--scout", ...base]
        : [req.task, req.project.name, "--mode", MODE_ARG[req.project.delivery_mode], ...base],
    );

    const briefFile = path.join(taskDir, "brief.md");
    await writeFile(briefFile, fillBrief(await readFile(briefFile, "utf8"), req.taskText, req.specText));

    try {
      const spawnArgs =
        req.role === "plan"
          ? [req.task, projectDir, "--scout", "--harness", harness, ...base]
          : [req.task, projectDir, "--mode", MODE_ARG[req.project.delivery_mode], "--yolo", "off", "--harness", harness, ...base];
      const spawned = await serial(`${this.fmHome}\0spawn`, async () => {
        await this.setPermissionMode(settings.missions.permission_mode);
        return this.scripts.spawn(spawnArgs);
      });
      return { task: req.task, ...spawned };
    } catch (err) {
      // A refused spawn leaves its launch brief behind, so a folder this call made is cleared for the next try.
      // A folder that was already there belongs to an earlier attempt (possibly a task that is running), so it is left alone.
      if (!taskDirExisted) await rm(taskDir, { recursive: true, force: true });
      // A spawn that could not get a worktree says why in its own window, and leaves the window, which the next try would be refused for.
      const full = await this.fullPoolMessage(req.task);
      await this.clearStrayWindow(req.task);
      if (full) throw new FactoryError("missions-unavailable", full);
      throw err;
    }
  }

  private windowTarget = (task: string) => `=${PRIMARY_SESSION}:=fm-${task}`;

  /**
   * Closes the window of a task that has no record. A spawn that fails after it opened its window, for want of a worktree for one, leaves it,
   * and the next try is then refused because the window is already there. A worker that is running always has a record, so none is ever closed here.
   */
  private async clearStrayWindow(task: string): Promise<void> {
    if (await stat(path.join(this.fmHome, "state", `${task}.meta`)).then(() => true, () => false)) return;
    await this.exec("tmux", ["kill-window", "-t", this.windowTarget(task)], { env: this.env, timeoutMs: 10_000 }).catch(() => undefined);
  }

  /** What the window of a spawn that could not get a worktree says, when it says the pool of worktrees is full. */
  private async fullPoolMessage(task: string): Promise<string | null> {
    const res = await this.exec("tmux", ["capture-pane", "-p", "-t", this.windowTarget(task), "-S", "-40"], { env: this.env, timeoutMs: 10_000 }).catch(() => null);
    const m = /all (\d+) worktrees are in use or dirty \(max_trees = (\d+)\)/.exec(res?.stdout ?? "");
    if (!m) return null;
    return `All ${m[1]} worktrees are in use or dirty, so a new worker has nowhere to start. A worktree is free once its worker is torn down, which the factory does when a plan is saved or a PR is merged. Run \`treehouse status\` in firstmate's project clone to see what holds them. The limit is max_trees = ${m[2]} in treehouse.toml.`;
  }

  steer(task: string, text: string, opts?: { resolveKey?: string }): Promise<void> {
    return this.scripts.send(task, text, opts?.resolveKey);
  }
  peek(task: string, lines?: number): Promise<string> {
    return this.scripts.peek(task, lines);
  }
  control(task: string, action: "interrupt" | "exit" | "relaunch"): Promise<void> {
    return this.scripts.control(task, action);
  }
  pressKey(task: string, key: ScreenKey): Promise<void> {
    return this.scripts.key(task, key);
  }
  teardown(task: string, opts?: { force?: boolean }): Promise<void> {
    return this.scripts.teardown(task, opts?.force);
  }
  async retire(task: string): Promise<void> {
    if (!TASK_ID.test(task)) throw new FactoryError("mission-failed", `Invalid task id: ${task}`);
    // A question the first mate holds for this task no longer applies. Left open, it would outlive the task and be reported again for the new one.
    await this.settleHold(task, "done", "The person started this task over in the web app, so the question no longer applies");
    // A task whose record is gone has nothing left for firstmate to tear down, and it refuses with "task record is not a regular file". An earlier try that
    // was cut short, or a worker that was torn down some other way, leaves it so, and it must not keep the person from starting the task over.
    const hasRecord = await stat(path.join(this.fmHome, "state", `${task}.meta`)).then(() => true, () => false);
    // Forced, because what the worker did is being thrown away on purpose, and a scout's gate would otherwise ask for its report to be filed first.
    if (hasRecord) await this.scripts.teardown(task, true);
    else await this.clearStrayWindow(task);
    // firstmate keeps the task's folder and refuses to write a brief over the one in it, so the worker's own files are set aside, not deleted.
    const dir = path.join(this.fmHome, "data", task);
    if (!(await stat(dir).then(() => true, () => false))) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const aside = this.home.resolve(".local", "replaced-tasks", `${task}-${stamp}`);
    await mkdir(path.dirname(aside), { recursive: true });
    await rename(dir, aside);
  }
  prCheck(task: string, pr: string): Promise<void> {
    return this.scripts.prCheck(task, pr);
  }
  async prMerge(task: string, pr: string): Promise<void> {
    // The merge script refuses a task that is still held for the captain. The person's approval of the merge is the answer, so the hold is lifted first.
    await this.settleHold(task, "release", "The person approved the merge in the web app");
    await this.scripts.prMerge(task, pr);
  }

  /**
   * Answers an open question that a first mate holds for the task, with the factory's own words. Does nothing when there is none, which is always the case
   * without a first mate, and when it cannot be told: the script that follows refuses on its own in that case, and says why.
   */
  private async settleHold(task: string, mode: "done" | "release", text: string): Promise<void> {
    if ((await this.scripts.captainHeld(task)) !== true) return;
    await this.scripts.captainAnswer(task, text, mode);
  }
  /**
   * An empty fleet before the first mission has ever been dispatched, when firstmate's home does not exist yet.
   * The pipeline, the gate and the first mate each ask for it, and the screens ask again every few seconds. It starts many programs, so on a machine that is slow
   * to start them each one takes a minute or more and the asks pile up, which makes every one slower. At most one runs, with one more waiting for it to end.
   */
  snapshot = coalesced(async (): Promise<FleetSnapshot> => {
    if (!(await stat(this.fmHome).then(() => true, () => false))) {
      return { schema: "fm-fleet-snapshot.v1", generated: new Date().toISOString(), tasks: [] };
    }
    return this.scripts.snapshot();
  });

  board(task: string): Promise<Board | null> {
    return findBoard({ fmHome: this.fmHome, task, env: this.baseEnv });
  }

  async readReport(task: string): Promise<string | null> {
    if (!TASK_ID.test(task)) return null;
    try {
      const text = await readFile(path.join(this.fmHome, "data", task, "report.md"), "utf8");
      return text.slice(0, 200_000);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }
}
