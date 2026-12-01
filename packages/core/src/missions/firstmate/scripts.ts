import { execFile } from "node:child_process";
import path from "node:path";
import { FactoryError } from "../../errors";
import type { ScreenKey } from "../types";
import { type InboxNote, type InboxReceipts, type PrimaryReady, REQUEST_ID, parseNote, parseReady, parseReceipts } from "./inbox";
import { type FleetSnapshot, parseSnapshot } from "./snapshot";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Set when the program was stopped for running past its time limit, which is told apart from a program that exited with 124 on its own. */
  timedOut?: true;
}

export interface ExecOptions {
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs: number;
  /** Written to the program's standard input, which is then closed. */
  input?: string;
  /** Ends the program when it aborts. Only runners that support it look at this. */
  signal?: AbortSignal;
}

export type ExecFn = (file: string, args: string[], opts: ExecOptions) => Promise<ExecResult>;

/**
 * What a program that did not finish cleanly comes to: its own exit code, 124 when it was stopped, or 127 when it never ran.
 * Only a program stopped for running past its time limit is marked `timedOut`. Output past maxBuffer stops a program too, and that is not a timeout.
 */
export function execFailure(err: { code?: string | number | null; killed?: boolean; message: string }, stdout: string, stderr: string): ExecResult {
  if (typeof err.code === "number") return { code: err.code, stdout, stderr };
  // The process never ran (for example ENOENT) or was stopped.
  const timedOut = err.killed === true && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
  return { code: err.killed ? 124 : 127, stdout: stdout ?? "", stderr: `${stderr ?? ""}\n${err.killed ? "timed out" : err.message}`, ...(timedOut ? { timedOut } : {}) };
}

/** execFile that never throws on a non-zero exit. Arguments are always an array, never a shell string. */
export const nodeExec: ExecFn = (file, args, opts) =>
  new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { env: opts.env, cwd: opts.cwd, timeout: opts.timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => resolve(err ? execFailure(err, stdout, stderr) : { code: 0, stdout, stderr }),
    );
    if (opts.input !== undefined) {
      // A program that exits without reading its input closes the pipe, which is not an error here.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(opts.input);
    }
  });

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * firstmate's scripts talk to an LLM supervisor: while no watcher runs they print "WATCHER DOWN" banners, while wake records are unread they say
 * to drain them with fm-wake-drain.sh, and teardown ends with an instruction to update a backlog. None of that is for us. Only exit codes and the
 * documented stable lines are used, and this keeps error messages free of that text, so an advisory line never reads as the reason for a failure.
 */
const NOISE = /WATCHER DOWN|SUPERVISION IS OFF|watcher still down|guard.*will still run|queued wakes pending|wake rows held by the live supervision branch/i;

export function cleanOutput(text: string, maxLines = 3, maxChars = 400): string {
  const lines = text
    .replace(ANSI, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !NOISE.test(l));
  return lines.slice(-maxLines).join(" | ").slice(0, maxChars);
}

export interface SpawnResult {
  window: string | null;
  worktree: string | null;
}

/**
 * How long fm-spawn.sh, fm-fleet-snapshot.sh and fm-teardown.sh may run before they are stopped. They start thousands of small programs between them, so how
 * long they take depends on how fast the machine starts one. A spawn took about half a minute while programs started quickly, and over five minutes on the same
 * machine once starting any program took 0.27 seconds (endpoint security software was running, the likely cause), when the snapshot took 69 seconds
 * and, while the machine was busy with other work, more than three minutes, and a teardown did not finish in one.
 * Stopping a spawn part way undoes it, so limits set for a fast machine fail every try on a slow one in the same way. They only have to catch a script that is stuck.
 */
export const SPAWN_TIMEOUT_MS = 15 * 60_000;
export const SNAPSHOT_TIMEOUT_MS = 5 * 60_000;
export const TEARDOWN_TIMEOUT_MS = 5 * 60_000;

/** What is said when a script that does a lot of work was stopped for running past its limit. Written by the factory, with nothing from the script in it. */
function ranTooLong(what: string, ms: number, undone: string): FactoryError {
  return new FactoryError(
    "mission-timeout",
    `${what} took longer than ${ms / 60_000} minutes, so it was stopped. ${undone} If this keeps happening, programs start very slowly on this machine, which security software that checks each one can cause`,
  );
}

/**
 * What fm-spawn.sh says when it is refused for a lock that another spawn or teardown holds. Each one is "busy, try again shortly": it is said before the
 * script creates anything (no record, window or worktree), so a retry starts from the same place. Two kinds of lock are involved. The home's task
 * set is held by a spawn or teardown in this home. The project's Treehouse lock is shared by every home on the machine whose clone has the same
 * origin, and a teardown of a finished worker holds it while it returns the slot, which the factory does not control (a first mate runs those).
 */
const LOCKED = new RegExp(
  [
    "task set is locked by (?:another spawn|a forced teardown|another operation)",
    "another Treehouse slot allocation or return is in progress",
    "another spawn or cleanup holds the shared project lock",
  ].join("|"),
  "i",
);

/**
 * How long a spawn waits out a lock: each of these many tries waits a little longer than the one before, up to 10 s, which comes to about a minute.
 * A teardown on a machine that is slow to start programs takes longer than the half minute it takes on a fast one, and the lock is held while it returns the slot.
 */
const LOCK_TRIES = 10;
const lockWaitMs = (afterTry: number) => Math.min(1500 * afterTry, 10_000);

/**
 * Typed access to firstmate's bin/fm-*.sh helpers, run headless (no primary agent), as verified in the M0 spike.
 * Always called with an absolute script path and an explicit environment.
 */
export class FirstmateScripts {
  private spawnQueue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly root: string,
    readonly env: NodeJS.ProcessEnv,
    private readonly exec: ExecFn = nodeExec,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  script(name: string): string {
    return path.join(this.root, "bin", name);
  }

  private run(name: string, args: string[], timeoutMs = 60_000, input?: string): Promise<ExecResult> {
    return this.exec(this.script(name), args, { env: this.env, timeoutMs, ...(input !== undefined ? { input } : {}) });
  }

  private fail(name: string, res: ExecResult): FactoryError {
    const why = cleanOutput(res.stderr) || cleanOutput(res.stdout) || `exit ${res.code}`;
    return new FactoryError("mission-failed", `${name} failed: ${why}`);
  }

  async brief(args: string[]): Promise<void> {
    const res = await this.run("fm-brief.sh", args);
    if (res.code !== 0) throw this.fail("fm-brief.sh", res);
  }

  /**
   * Spawns are serialised: two at once on one home are refused ("task set is locked by another spawn"), and so is a spawn while a teardown, in this home or
   * another, is allocating or returning a slot of the same project ("another Treehouse slot allocation or return is in progress").
   * Those refusals mean "try again shortly", unlike exit 75, which means the project or lane is at capacity and the task stays queued.
   */
  spawn(args: string[]): Promise<SpawnResult> {
    const attempt = async (): Promise<SpawnResult> => {
      for (let n = 1; n <= LOCK_TRIES; n++) {
        const res = await this.run("fm-spawn.sh", args, SPAWN_TIMEOUT_MS);
        if (res.timedOut) throw ranTooLong("Starting the worker", SPAWN_TIMEOUT_MS, "Nothing was left running, so starting it again is safe.");
        if (res.code === 0) {
          const line = res.stdout.split("\n").find((l) => l.startsWith("spawned "));
          return {
            window: line?.match(/\bwindow=(\S+)/)?.[1] ?? null,
            worktree: line?.match(/\bworktree=(.*)$/)?.[1]?.trim() ?? null,
          };
        }
        if (res.code === 75) {
          throw new FactoryError("mission-deferred", "firstmate has no free capacity for this task right now. It stays queued; try again later");
        }
        if (LOCKED.test(res.stderr)) {
          if (n < LOCK_TRIES) {
            await this.sleep(lockWaitMs(n));
            continue;
          }
          throw new FactoryError(
            "mission-failed",
            `${this.fail("fm-spawn.sh", res).message}. It was still busy after ${n} tries over about a minute. Nothing was started, so starting it again is safe`,
          );
        }
        throw this.fail("fm-spawn.sh", res);
      }
      throw new FactoryError("mission-failed", "fm-spawn.sh stayed locked by another spawn or teardown");
    };
    const next = this.spawnQueue.then(attempt, attempt);
    this.spawnQueue = next.catch(() => undefined);
    return next;
  }

  async send(task: string, text: string, resolveKey?: string): Promise<void> {
    // A leading dash would be read as an option by the script.
    const body = text.startsWith("-") ? ` ${text}` : text;
    const args = [task, ...(resolveKey ? ["--resolve-key", resolveKey] : []), body];
    const res = await this.run("fm-send.sh", args);
    if (res.code !== 0) throw this.fail("fm-send.sh", res);
  }

  async peek(task: string, lines = 40): Promise<string> {
    const res = await this.run("fm-peek.sh", [task, String(lines)]);
    if (res.code !== 0) throw this.fail("fm-peek.sh", res);
    return res.stdout.replace(ANSI, "");
  }

  /**
   * Whether a first mate is live and can take a note. Null when nothing could be read, which is what a home with no first mate looks like.
   * It never takes the session lock, and it prints JSON on its own (it takes no flag).
   */
  async ready(): Promise<PrimaryReady | null> {
    const res = await this.run("fm-inbox.sh", ["ready"], 20_000);
    return parseReady(res.stdout);
  }

  /** Leaves a note for the first mate. A repeat of the same request id is answered "replay" and leaves nothing new. Exit 3 is saved but not announced. */
  async inboxNote(requestId: string, text: string): Promise<InboxNote> {
    if (!REQUEST_ID.test(requestId)) throw new FactoryError("mission-failed", `Not a request id firstmate accepts: ${requestId}`);
    const body = text.replace(/\r/g, "").trim();
    if (body === "") throw new FactoryError("mission-failed", "A note to the first mate cannot be empty");
    // The -- keeps a note that starts with a dash from being read as an option.
    const res = await this.run("fm-inbox.sh", ["note", "--request-id", requestId, "--json", "--", body.slice(0, 4000)]);
    const note = parseNote(res.stdout);
    if (!note?.saved) throw this.fail("fm-inbox.sh", res);
    return note;
  }

  /** What the first mate has done with the notes left for it: notes waiting, notes handled, and its replies after `after`. */
  async inboxReceipts(after?: string): Promise<InboxReceipts> {
    const res = await this.run("fm-inbox.sh", ["receipts", ...(after ? ["--after", after] : [])], 20_000);
    const receipts = parseReceipts(res.stdout);
    if (!receipts) throw this.fail("fm-inbox.sh", res);
    return receipts;
  }

  /** One named key, through firstmate's own key path, which finds the task's window and refuses a window that is not that task's. */
  async key(task: string, key: ScreenKey): Promise<void> {
    if (key !== "Down" && key !== "Up" && key !== "Enter") throw new FactoryError("mission-failed", `Not a key the factory presses: ${String(key)}`);
    const res = await this.run("fm-send.sh", [task, "--key", key]);
    if (res.code !== 0) throw this.fail("fm-send.sh", res);
  }

  async control(task: string, action: "interrupt" | "exit" | "relaunch"): Promise<void> {
    const res = await this.run("fm-control.sh", [task, action]);
    if (res.code !== 0) throw this.fail("fm-control.sh", res);
  }

  /**
   * Says a finished scout has no unresolved question for the captain, which firstmate wants on record before it tears the scout down.
   * It refuses while a decision of the scout's is still open, so it can only ever say so when that is true.
   */
  async attestNoCaptainCalls(task: string): Promise<void> {
    const res = await this.run("fm-captain-hold.sh", ["complete", task, "--none"], 60_000);
    if (res.code !== 0) throw this.fail("fm-captain-hold.sh", res);
  }

  async teardown(task: string, force = false): Promise<void> {
    // Its stdout ends with an instruction aimed at an LLM supervisor. Only the exit code matters here.
    const res = await this.run("fm-teardown.sh", force ? [task, "--force"] : [task], TEARDOWN_TIMEOUT_MS);
    if (res.timedOut) throw ranTooLong("Tearing the worker down", TEARDOWN_TIMEOUT_MS, "It may be only partly torn down, so ask again.");
    if (res.code !== 0) throw this.fail("fm-teardown.sh", res);
  }

  async prCheck(task: string, pr: string): Promise<void> {
    const res = await this.run("fm-pr-check.sh", [task, pr]);
    if (res.code !== 0) throw this.fail("fm-pr-check.sh", res);
  }

  async prMerge(task: string, pr: string): Promise<void> {
    const res = await this.run("fm-pr-merge.sh", [task, pr], 180_000);
    if (res.code !== 0) throw this.fail("fm-pr-merge.sh", res);
  }

  /**
   * Whether the task is an open question held for the captain, which is something only a first mate creates.
   * Null when it could not be told, so a caller that must never close a live question can treat that as its own case.
   * A home with no backlog records no questions, and is "no".
   */
  async captainHeld(task: string): Promise<boolean | null> {
    const res = await this.run("fm-captain-hold.sh", ["open", task, "--distinguish-absent"], 30_000);
    if (res.code === 0) return true;
    return res.code === 1 || res.code === 3 ? false : null;
  }

  /**
   * Answers the open question held for a task, in the person's name and with the factory's own words, through firstmate's one keyed-answer intake.
   * "done" closes the question. "release" lifts the hold so the work goes on, which a merge needs. Throws unless the question was closed.
   */
  async captainAnswer(task: string, text: string, mode: "done" | "release"): Promise<void> {
    const tidy = (value: string) => value.replace(/[\t\r\n]+/g, " ").trim();
    const line = [task, tidy(text), "software-factory", ...(mode === "release" ? ["release"] : [])].join("\t");
    const res = await this.run("fm-captain-hold.sh", ["answers", "--any-origin", "--source", "software-factory"], 60_000, `${line}\n`);
    if (res.code !== 0 || !/^closed: /m.test(res.stdout)) throw this.fail("fm-captain-hold.sh", res);
  }

  async snapshot(): Promise<FleetSnapshot> {
    const res = await this.run("fm-fleet-snapshot.sh", ["--json"], SNAPSHOT_TIMEOUT_MS);
    if (res.timedOut) throw ranTooLong("Reading what the workers are doing", SNAPSHOT_TIMEOUT_MS, "Nothing was changed, so trying again is safe.");
    if (res.code !== 0) throw this.fail("fm-fleet-snapshot.sh", res);
    return parseSnapshot(res.stdout);
  }
}
