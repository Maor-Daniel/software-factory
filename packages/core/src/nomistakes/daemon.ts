import { spawn as nodeSpawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { cleanOutput } from "../missions/firstmate/scripts";
import { serial } from "../queue";
import { type NoMistakesClient, nmHome, socketPathProblem } from "./client";

export interface DaemonOptions {
  home: FactoryHome;
  client: NoMistakesClient;
  /** Tests replace these. */
  spawn?: typeof nodeSpawn;
  sleep?: (ms: number) => Promise<void>;
  startTimeoutMs?: number;
}

/**
 * Runs the factory's own no-mistakes daemon. When a command finds no daemon it starts one itself, and on macOS that installs a launchd
 * agent outside the factory's home, so the factory starts the daemon first with the foreground command and its own home (docs/adapter-contracts.md 2.2).
 * It is started detached, so runs carry on if the factory server restarts, and the next start finds it healthy and leaves it alone.
 */
export class GateDaemon {
  private readonly spawn: typeof nodeSpawn;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;

  constructor(private readonly opts: DaemonOptions) {
    this.spawn = opts.spawn ?? nodeSpawn;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = opts.startTimeoutMs ?? 15_000;
  }

  get logFile(): string {
    return this.opts.home.resolve(".local", "logs", "no-mistakes-daemon.log");
  }

  running(): Promise<boolean> {
    return this.opts.client.daemonRunning(true);
  }

  /** Starts the daemon if it is not running. Calls are queued, so two builds at once start one daemon. */
  ensure(): Promise<void> {
    return serial(`${nmHome(this.opts.home)}\0daemon`, () => this.start());
  }

  stop(force = false): Promise<{ stopped: boolean; message: string }> {
    return this.opts.client.stopDaemon(force);
  }

  private async start(): Promise<void> {
    const { client, home } = this.opts;
    if (await client.daemonRunning(true)) return;
    const problem = socketPathProblem(home);
    if (problem) throw new FactoryError("gate-unavailable", problem);

    mkdirSync(nmHome(home), { recursive: true });
    mkdirSync(home.resolve(".local", "logs"), { recursive: true });
    const fd = openSync(this.logFile, "a");
    const seen = { error: null as Error | null, exit: null as number | null };
    try {
      const child = this.spawn(client.binary, ["daemon", "run"], { env: client.env, detached: true, stdio: ["ignore", fd, fd] });
      child.once("error", (e) => {
        seen.error = e;
      });
      child.once("exit", (code) => {
        seen.exit = code ?? -1;
      });
      child.unref();
    } finally {
      closeSync(fd);
    }

    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      await this.sleep(200);
      if (seen.error) {
        throw new FactoryError("gate-unavailable", `The no-mistakes daemon could not be started: ${(seen.error as NodeJS.ErrnoException).code === "ENOENT" ? "no-mistakes is not installed, or is not on the PATH of the factory server" : seen.error.message}`);
      }
      if (await client.daemonRunning(true)) return;
      if (seen.exit !== null) {
        throw new FactoryError("gate-unavailable", `The no-mistakes daemon exited right after it started (code ${seen.exit}). ${await this.logTail()}`.trim());
      }
    }
    throw new FactoryError("gate-unavailable", `The no-mistakes daemon did not come up within ${Math.round(this.timeoutMs / 1000)} seconds. Its log is ${this.logFile}`);
  }

  private async logTail(): Promise<string> {
    try {
      return cleanOutput(await readFile(this.logFile, "utf8"), 2, 300);
    } catch {
      return "";
    }
  }
}
