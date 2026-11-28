import type { ExecFn, ExecResult } from "../src";

export interface FakeWindow {
  dead: boolean;
}

/**
 * A tmux that lives in memory, for tests of the first mate's window. It answers the few commands the first mate uses, records every call and
 * every key typed, and lets a test decide what the pane shows. A window is dead after the process in it exits, as with remain-on-exit.
 */
export class FakeTmux {
  session = false;
  windows = new Map<string, FakeWindow>();
  /** What capture-pane prints. */
  pane = "";
  calls: string[][] = [];
  /** Text typed with send-keys -l, and keys pressed, in order. */
  typed: string[] = [];
  keys: string[] = [];
  /** Runs when a window is created. */
  onLaunch: ((args: string[]) => void | Promise<void>) | null = null;
  /** Runs for each key pressed, so a test can make the pane react like a dialog. */
  onKey: ((key: string) => void) | null = null;
  /** Command names that fail with exit 1, for example "send-keys". */
  failing = new Set<string>();
  /** Fails a call for which this returns true, for example only the Enter key. */
  failWhen: ((args: string[]) => boolean) | null = null;
  /** After /exit is typed, how many listings of the windows still show the process running before it has exited. */
  exitAfterListings = 0;
  private exiting = 0;

  private ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
  private fail = (): ExecResult => ({ code: 1, stdout: "", stderr: "tmux failed" });

  exec: ExecFn = async (file, args) => {
    if (file !== "tmux") return { code: 127, stdout: "", stderr: `unexpected command ${file}` };
    this.calls.push(args);
    const [cmd = "", ...rest] = args;
    if (this.failing.has(cmd) || this.failWhen?.(args)) return this.fail();
    const flag = (name: string) => {
      const i = rest.indexOf(name);
      return i === -1 ? undefined : rest[i + 1];
    };
    switch (cmd) {
      case "has-session":
        return this.session ? this.ok() : this.fail();
      case "new-session":
      case "new-window": {
        this.session = true;
        this.windows.set(flag("-n") ?? "", { dead: false });
        await this.onLaunch?.(rest);
        return this.ok();
      }
      case "list-windows": {
        if (!this.session) return this.fail();
        if (this.exiting > 0 && --this.exiting === 0) for (const w of this.windows.values()) w.dead = true;
        return this.ok([...this.windows].map(([name, w]) => `${name}\t${w.dead ? 1 : 0}`).join("\n"));
      }
      case "send-keys": {
        const literal = rest.includes("-l");
        const last = rest[rest.length - 1] ?? "";
        if (literal) {
          this.typed.push(last);
          if (last === "/exit") {
            if (this.exitAfterListings > 0) this.exiting = this.exitAfterListings;
            else for (const w of this.windows.values()) w.dead = true;
          }
        } else {
          this.keys.push(last);
          this.onKey?.(last);
        }
        return this.ok();
      }
      case "capture-pane":
        return this.windows.size > 0 ? this.ok(this.pane) : this.fail();
      case "kill-window": {
        const name = (flag("-t") ?? "").split(":")[1] ?? "";
        this.windows.delete(name);
        return this.ok();
      }
      default:
        return this.ok();
    }
  };

  /** The calls to one tmux command. */
  of(cmd: string): string[][] {
    return this.calls.filter((c) => c[0] === cmd);
  }
}
