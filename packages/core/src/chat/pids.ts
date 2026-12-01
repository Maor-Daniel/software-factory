import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { FactoryHome } from "../home";

const exec = promisify(execFile);

/** What the factory wrote down about a process it started: enough to know it again, and to never mistake a stranger for it. */
export interface RecordedPid {
  pid: number;
  /** Epoch milliseconds when it was started. */
  at: number;
  conversation: string;
  /** The factory server that started it. While that server is alive, the process is its own and is not an orphan. */
  owner?: number;
}

const file = (home: FactoryHome) => home.resolve(".local", "chat", "running.json");

async function read(home: FactoryHome): Promise<RecordedPid[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file(home), "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p): p is RecordedPid => typeof p?.pid === "number" && typeof p?.at === "number" && typeof p?.conversation === "string" && (p.owner === undefined || typeof p.owner === "number"));
  } catch {
    return [];
  }
}

async function write(home: FactoryHome, list: RecordedPid[]): Promise<void> {
  await mkdir(home.resolve(".local", "chat"), { recursive: true });
  const tmp = `${file(home)}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(list), "utf8");
  await rename(tmp, file(home));
}

/** Writes and removes entries one after the other, so two turns ending together never lose each other's change. */
export class PidRegistry {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly home: FactoryHome) {}

  private enqueue(change: (list: RecordedPid[]) => RecordedPid[]): Promise<void> {
    const next = this.chain.then(async () => write(this.home, change(await read(this.home)))).catch(() => undefined);
    this.chain = next;
    return next as Promise<void>;
  }

  add(entry: RecordedPid): Promise<void> {
    return this.enqueue((l) => [...l.filter((p) => p.pid !== entry.pid), { ...entry, owner: entry.owner ?? process.pid }]);
  }

  remove(pid: number): Promise<void> {
    return this.enqueue((l) => l.filter((p) => p.pid !== pid));
  }

  /**
   * Ends the processes an earlier factory server left behind when it was killed hard. A recorded id is only ended when its owning server is gone
   * and what runs under it now still looks like our own `claude -p`, so a live server's turns and a process id reused by something else are left alone.
   * It runs in the registry's queue, so an entry added meanwhile is never lost. Returns the ids that were ended.
   */
  sweep(opts: SweepOptions = {}): Promise<number[]> {
    const look = opts.commandOf ?? commandOf;
    const alive = opts.alive ?? isAlive;
    const kill =
      opts.kill ??
      ((pid: number) => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          process.kill(pid, "SIGKILL");
        }
      });
    const ended: number[] = [];
    const next = this.chain
      .then(async () => {
        const list = await read(this.home);
        const keep: RecordedPid[] = [];
        for (const entry of list) {
          if (entry.owner !== undefined && alive(entry.owner)) {
            keep.push(entry);
            continue;
          }
          const command = await look(entry.pid);
          if (command === null || !looksLikeOurClaude(command, opts.bin)) continue;
          try {
            kill(entry.pid);
            ended.push(entry.pid);
          } catch {
            // Already gone between the check and the kill.
          }
        }
        if (list.length > 0) await write(this.home, keep);
      })
      .catch(() => undefined);
    this.chain = next;
    return next.then(() => ended);
  }

  /** What the registry holds now. */
  list(): Promise<RecordedPid[]> {
    return this.chain.then(() => read(this.home));
  }
}

/** The command line of a process, or null when there is no such process. */
export type CommandOf = (pid: number) => Promise<string | null>;

export const commandOf: CommandOf = async (pid) => {
  try {
    const { stdout } = await exec("ps", ["-p", String(pid), "-o", "command="], { timeout: 5000 });
    const text = stdout.trim();
    return text === "" ? null : text;
  } catch {
    return null;
  }
};

/** Whether a command line is one of ours: the Claude Code program in print mode. A reused process id never matches. */
export function looksLikeOurClaude(command: string, bin = "claude"): boolean {
  const name = bin.split("/").pop() ?? bin;
  return command.includes(name) && /(^|\s)-p(\s|$)/.test(command) && command.includes("stream-json");
}

export interface SweepOptions {
  bin?: string;
  commandOf?: CommandOf;
  kill?: (pid: number) => void;
  alive?: (pid: number) => boolean;
}

/** Whether a process with this id exists. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Sweeps the orphans of the registry in this home. */
export function sweepOrphans(home: FactoryHome, opts: SweepOptions = {}): Promise<number[]> {
  return new PidRegistry(home).sweep(opts);
}
