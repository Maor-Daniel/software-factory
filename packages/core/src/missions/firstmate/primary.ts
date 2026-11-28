import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { chooseDialogOption } from "../../claude/choose";
import { type ScreenDialog, parseScreenDialog } from "../../claude/screen";
import { FactoryError } from "../../errors";
import { serial } from "../../queue";
import type { ScreenKey } from "../types";
import type { PrimaryReady } from "./inbox";
import type { ExecFn, FirstmateScripts } from "./scripts";

/** The private tmux session firstmate keeps its windows in, and the window the first mate runs in. Both are firstmate's own names. */
export const PRIMARY_SESSION = "firstmate";
export const PRIMARY_WINDOW = "main";

/** What the spike measured: Sonnet at medium effort, the way firstmate's own lab runs a first mate. */
const PRIMARY_MODEL = "sonnet";
const PRIMARY_EFFORT = "medium";

/**
 * firstmate's session start stops itself after 120 seconds and then never records that it finished, so a first mate that is slow to start sits
 * there without ever being told its work. Measured on a home with seven tasks in flight: 149 seconds as shipped, 54 with the serial per-task
 * liveness read cut from 10 seconds to 3. The hook that runs the script is itself killed at 180 seconds, so the bound stays under that.
 * Both are firstmate's own documented settings.
 */
export const SESSION_START_BOUND_S = 170;
export const SESSION_ENDPOINT_BOUND_S = 3;

const POLICY_START = "<!-- factory:first-mate-policy:start -->";
const POLICY_END = "<!-- factory:first-mate-policy:end -->";

/**
 * The standing instructions the first mate reads in its session-start digest, from `data/captain.md`, firstmate's own place for them.
 * The first mate is an AI, so this is a request and not a guard: the factory checks that it was obeyed (derive.ts notes any answer
 * that was not sent by the factory), and every decision still goes through the factory's cards.
 */
export const FIRST_MATE_POLICY = [
  "- This home is run by a web app, which is the captain's only interface. The captain does not read this terminal.",
  "- Housekeeping only. Keep supervision alive, and re-ring a worker that has not read its steering inbox. When the web app asks in a note, tear down a finished ship or scout task and attest its decision inventory as empty.",
  "- Never answer a worker's needs-decision, blocked or board-review item yourself, and never use fm-send --resolve-key for one. Do not choose between options for the captain. Report each one in one plain sentence that names the task, and leave it open.",
  "- Never merge, push, edit project files, or answer a trust or permission dialog in a worker's window.",
  "- Do not spawn or start workers. The web app starts every worker, sends every worker its next step such as the review gate, and registers every pull request. Do not send a worker /no-mistakes and do not run fm-pr-check.sh.",
  "- Do not create or change a backlog: no fm-captain-hold.sh hold, no tasks-axi, no edits to data/backlog.md. The web app keeps its own record of what is waiting on the captain.",
  "- Reply to every note from the web app with fm-inbox.sh reply, in one sentence.",
].join("\n");

/** The text of `data/captain.md` with the factory's block in it: replaced where it is, or put at the top, and everything else kept. */
export function withPolicy(existing: string): string {
  const block = `${POLICY_START}\n${FIRST_MATE_POLICY}\n${POLICY_END}`;
  const from = existing.indexOf(POLICY_START);
  const to = existing.indexOf(POLICY_END);
  if (from !== -1 && to > from) return `${existing.slice(0, from)}${block}${existing.slice(to + POLICY_END.length)}`;
  const rest = existing.trim() === "" ? "" : `\n\n${existing.trim()}`;
  return `# Captain preferences\n\n${block}${rest}\n`;
}

/** What the first mate is told on every start, after its session-start digest is in. */
/**
 * Once a home has a backlog, firstmate refuses to start any task the backlog does not list, and the web app does not keep one.
 * A first mate could create one by holding a question, so the home says its backlog is edited by hand, which firstmate documents as the way
 * to turn that refusal off (docs/configuration.md, "Required tools and manual mode"). Safe to run again.
 */
export async function keepBacklogManual(fmHome: string): Promise<void> {
  await mkdir(path.join(fmHome, "config"), { recursive: true });
  await writeFile(path.join(fmHome, "config", "backlog-backend"), "manual\n");
}

export const FIRST_INSTRUCTION =
  "The web app that runs this home has just started you. Follow AGENTS.md and the standing preferences in data/captain.md. You do housekeeping only: report anything that needs the captain, and answer nothing for the captain.";

export type PrimaryState = "off" | "starting" | "needs-you" | "running";

export interface PrimaryStatus {
  state: PrimaryState;
  /** The window is there and its process has not exited. */
  window: boolean;
  /** firstmate's own report of whether a first mate is live and can take a note. */
  ready: PrimaryReady | null;
  /** A Claude Code question the first mate is stopped at, such as trusting its folder. Only a person can answer it. */
  dialog: ScreenDialog | null;
}

export interface PrimaryDeps {
  /** The firstmate clone the first mate runs in: its hooks load only when this is the folder it starts in. */
  root: string;
  fmHome: string;
  /** The tmux socket folder every firstmate call uses, so the first mate sees the workers' windows. */
  tmuxDir: string;
  /** The factory's mission environment. It is also what the tmux server starts with, so API keys are not in it. */
  env: NodeJS.ProcessEnv;
  exec: ExecFn;
  /** Only what it reads from firstmate: whether a first mate is live. */
  scripts: Pick<FirstmateScripts, "ready">;
  sleep?: (ms: number) => Promise<void>;
  /** How long a start waits for firstmate's session start to finish. */
  startTimeoutMs?: number;
  /** How long a stop waits for the first mate to exit before it closes the window. */
  stopTimeoutMs?: number;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A real first mate: a Claude Code session in the firstmate clone that supervises the crew. The factory starts it when there is work, stops it when there
 * is none, and talks to it through firstmate's inbox. What it does and does not do is in docs/adapter-contracts.md section 9.
 */
export class FirstMatePrimary {
  constructor(private readonly deps: PrimaryDeps) {}

  private get sleep() {
    return this.deps.sleep ?? wait;
  }

  private state(...parts: string[]): string {
    return path.join(this.deps.fmHome, "state", ...parts);
  }

  private tmux(args: string[], timeoutMs = 15_000) {
    return this.deps.exec("tmux", args, { env: this.deps.env, timeoutMs });
  }

  /** Writes what the first mate needs in the home: the policy, and the opt-out of firstmate's headless supervision host. Safe to run again. */
  async prepare(): Promise<void> {
    await mkdir(path.join(this.deps.fmHome, "data"), { recursive: true });
    await mkdir(path.join(this.deps.fmHome, "config"), { recursive: true });
    await keepBacklogManual(this.deps.fmHome);
    const file = path.join(this.deps.fmHome, "data", "captain.md");
    const existing = await readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? "" : Promise.reject(err)));
    const next = withPolicy(existing);
    if (next !== existing) await writeFile(file, next);
    // The headless host's own agent may answer routine worker questions and spends tokens on every wake, so only this first mate acts.
    await writeFile(path.join(this.deps.fmHome, "config", "supervision-host-off"), "");
  }

  /** Is the window there with a process still running in it? A window whose process has exited is kept by tmux until it is closed. */
  private async windowAlive(): Promise<{ exists: boolean; alive: boolean }> {
    const res = await this.tmux(["list-windows", "-t", PRIMARY_SESSION, "-F", "#{window_name}\t#{pane_dead}"]);
    if (res.code !== 0) return { exists: false, alive: false };
    const line = res.stdout.split("\n").find((l) => l.split("\t")[0] === PRIMARY_WINDOW);
    if (line === undefined) return { exists: false, alive: false };
    return { exists: true, alive: line.split("\t")[1]?.trim() === "0" };
  }

  private target = `${PRIMARY_SESSION}:${PRIMARY_WINDOW}`;

  /** What the first mate's window shows, as a Claude Code dialog when it is stopped at one. */
  async screen(): Promise<ScreenDialog | null> {
    const res = await this.tmux(["capture-pane", "-p", "-t", this.target, "-S", "-60"]);
    return res.code === 0 ? parseScreenDialog(res.stdout) : null;
  }

  async status(): Promise<PrimaryStatus> {
    const window = await this.windowAlive();
    if (!window.alive) return { state: "off", window: false, ready: null, dialog: null };
    const [dialog, ready] = await Promise.all([this.screen(), this.deps.scripts.ready()]);
    const state: PrimaryState = dialog ? "needs-you" : ready?.can_receive === true ? "running" : "starting";
    return { state, window: true, ready, dialog };
  }

  /** The pid of the Claude process that holds the session lock, which is how one run of the first mate is told from the next. */
  private async lockPid(): Promise<string | null> {
    const text = await readFile(this.state(".lock"), "utf8").catch(() => "");
    return /^\d+$/.test(text.split("\n")[0]?.trim() ?? "") ? (text.split("\n")[0] as string).trim() : null;
  }

  private async typeText(text: string): Promise<void> {
    const typed = await this.tmux(["send-keys", "-t", this.target, "-l", text]);
    if (typed.code !== 0) throw new FactoryError("mission-failed", "Could not type into the first mate's window");
    await this.sleep(300);
    const entered = await this.tmux(["send-keys", "-t", this.target, "Enter"]);
    if (entered.code !== 0) throw new FactoryError("mission-failed", "Could not press Enter in the first mate's window");
  }

  /** Presses one key in the first mate's window. Only the keys that move a dialog's highlight and choose. */
  async pressKey(key: ScreenKey): Promise<void> {
    if (key !== "Down" && key !== "Up" && key !== "Enter") throw new FactoryError("mission-failed", `Not a key the factory presses: ${String(key)}`);
    const res = await this.tmux(["send-keys", "-t", this.target, key]);
    if (res.code !== 0) throw new FactoryError("mission-failed", "Could not press a key in the first mate's window");
  }

  /** Chooses an option of the dialog the first mate is stopped at, with the same checks as for a worker. */
  async answerScreen(dialogId: string, option: string): Promise<void> {
    await serial(`first-mate-screen:${this.deps.fmHome}`, () =>
      chooseDialogOption({ read: () => this.screen(), press: (key) => this.pressKey(key), dialogId, option, owner: "first mate", sleep: this.deps.sleep }),
    );
  }

  /**
   * Brings the first mate to running and tells it where it stands. Safe to call again and again: it starts the window when there is none, waits
   * out firstmate's session start, types the first instruction once for each run of the process, and leaves a dialog for a person.
   */
  ensureRunning(): Promise<PrimaryStatus> {
    return serial(`first-mate:${this.deps.fmHome}`, async () => {
      await this.prepare();
      let window = await this.windowAlive();
      if (window.exists && !window.alive) {
        await this.tmux(["kill-window", "-t", this.target]);
        window = { exists: false, alive: false };
      }
      if (!window.alive) await this.launch();
      const status = await this.status();
      if (status.dialog || !status.window) return status;
      await this.introduce();
      return this.status();
    });
  }

  private async launch(): Promise<void> {
    // A marker from an earlier run would make the wait below return at once.
    await rm(this.state(".session-start-complete"), { force: true });
    const env = ["FM_HOME", "TMUX_TMPDIR", "NM_HOME"].flatMap((name) => (this.deps.env[name] ? ["-e", `${name}=${this.deps.env[name]}`] : []));
    const command = [
      ...env,
      "-e", "FM_BACKEND=tmux",
      "-e", `FM_SESSION_START_TIMEOUT=${SESSION_START_BOUND_S}`,
      "-e", `FM_SESSION_START_ENDPOINT_TIMEOUT=${SESSION_ENDPOINT_BOUND_S}`,
      "-e", "DISABLE_AUTOUPDATER=1",
      "-e", "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false",
      "-c", this.deps.root,
      "claude", "--setting-sources", "project,local", "--model", PRIMARY_MODEL, "--effort", PRIMARY_EFFORT, "--permission-mode", "auto",
    ];
    const hasSession = (await this.tmux(["has-session", "-t", PRIMARY_SESSION])).code === 0;
    const res = hasSession
      ? await this.tmux(["new-window", "-d", "-t", `${PRIMARY_SESSION}:`, "-n", PRIMARY_WINDOW, ...command])
      : await this.tmux(["new-session", "-d", "-s", PRIMARY_SESSION, "-n", PRIMARY_WINDOW, "-x", "200", "-y", "50", ...command]);
    if (res.code !== 0) throw new FactoryError("mission-failed", "Could not start the first mate's window");
    // Keeps the window when claude exits, so the exit is seen and the window is closed deliberately.
    await this.tmux(["set-option", "-w", "-t", this.target, "remain-on-exit", "on"]);
  }

  /** Waits for firstmate's session start to finish, and then types the first instruction, once for each run of the Claude process. */
  private async introduce(): Promise<void> {
    const marker = this.state(".factory-first-instruction");
    const deadline = Date.now() + (this.deps.startTimeoutMs ?? 90_000);
    while (!(await stat(this.state(".session-start-complete")).then(() => true, () => false))) {
      if (await this.screen()) return; // a dialog: a person has to answer it, and this runs again afterwards
      if (Date.now() >= deadline) return; // it is still starting, and this runs again
      await this.sleep(2000);
    }
    const pid = await this.lockPid();
    if (pid === null) return;
    if ((await readFile(marker, "utf8").catch(() => "")).trim() === pid) return;
    await this.typeText(FIRST_INSTRUCTION);
    await writeFile(marker, `${pid}\n`);
  }

  /** Ends the first mate: asks Claude Code to exit, and closes the window if it has not gone, or at once if it is stopped at a dialog. */
  stop(): Promise<void> {
    return serial(`first-mate:${this.deps.fmHome}`, async () => {
      const window = await this.windowAlive();
      if (!window.exists) return;
      if (window.alive && !(await this.screen())) {
        await this.typeText("/exit");
        const deadline = Date.now() + (this.deps.stopTimeoutMs ?? 15_000);
        while (Date.now() < deadline && (await this.windowAlive()).alive) await this.sleep(500);
      }
      await this.tmux(["kill-window", "-t", this.target]);
    });
  }
}
