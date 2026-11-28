import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FIRST_INSTRUCTION, FIRST_MATE_POLICY, FirstMatePrimary, type PrimaryReady, withPolicy } from "../src";
import { FakeTmux } from "./fake-tmux";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const LIVE: PrimaryReady = { schema: "fm-primary-ready.v1", lock: { state: "held", pid: 4242, live_harness: true }, wake_consumer: { state: "healthy" }, can_receive: true };
const RULE = "─".repeat(50);
const TRUST = [RULE, " Accessing workspace:", " /fm", " Quick safety check: Is this a project you created or one you trust?", "", " ❯ No, exit", "   Yes, I trust this folder", "", " Enter to confirm · Esc to cancel"].join("\n");

async function setup(opts: { startTimeoutMs?: number; ready?: PrimaryReady | null; onSleep?: () => void } = {}) {
  const base = await tempDir();
  const fmHome = path.join(base, "fm-home");
  await mkdir(path.join(fmHome, "state"), { recursive: true });
  const tmux = new FakeTmux();
  const ref = { ready: opts.ready === undefined ? LIVE : opts.ready };
  /** What a real claude does on start: takes the session lock and finishes firstmate's session start. */
  const startsLike = (pid: string) => async () => {
    await writeFile(path.join(fmHome, "state", ".lock"), `${pid}\n`);
    await writeFile(path.join(fmHome, "state", ".session-start-complete"), `${pid}\n`);
  };
  tmux.onLaunch = startsLike("4242");
  const primary = new FirstMatePrimary({
    root: "/fm",
    fmHome,
    tmuxDir: "/t",
    env: { FM_HOME: fmHome, TMUX_TMPDIR: "/t", NM_HOME: "/nm" },
    exec: tmux.exec,
    scripts: { ready: async () => ref.ready },
    sleep: async () => opts.onSleep?.(),
    startTimeoutMs: opts.startTimeoutMs ?? 200,
    stopTimeoutMs: 200,
  });
  return { base, fmHome, tmux, primary, ref, startsLike, file: (...p: string[]) => path.join(fmHome, ...p) };
}

describe("withPolicy", () => {
  it("makes a file with the heading and the factory's block when there is none", () => {
    const text = withPolicy("");
    expect(text).toContain("# Captain preferences");
    expect(text).toContain("<!-- factory:first-mate-policy:start -->");
    expect(text).toContain(FIRST_MATE_POLICY);
    expect(text.trimEnd().endsWith("<!-- factory:first-mate-policy:end -->")).toBe(true);
  });

  it("puts its block above preferences that are already there, and keeps every one of them", () => {
    const existing = "# Captain preferences\n\n- Likes short answers.\n- Never uses emoji.\n";
    const text = withPolicy(existing);
    expect(text).toContain("- Likes short answers.");
    expect(text).toContain("- Never uses emoji.");
    expect(text.indexOf("factory:first-mate-policy:start")).toBeLessThan(text.indexOf("Likes short answers"));
  });

  it("replaces its own block where it is and is the same on a second run", () => {
    const once = withPolicy("- A preference\n");
    expect(withPolicy(once)).toBe(once);
    const edited = once.replace(FIRST_MATE_POLICY, "- an old rule");
    const fixed = withPolicy(edited);
    expect(fixed).toContain(FIRST_MATE_POLICY);
    expect(fixed).not.toContain("an old rule");
    expect(fixed).toContain("- A preference");
    expect(fixed.match(/factory:first-mate-policy:start/g)).toHaveLength(1);
  });

  it("does not trust an end marker that comes before the start marker", () => {
    const odd = "<!-- factory:first-mate-policy:end -->\n- a preference\n<!-- factory:first-mate-policy:start -->\n- more\n";
    // Nothing is cut out of what was there: a whole block goes on top, and the odd text stays below it as it was.
    expect(withPolicy(odd)).toBe(`# Captain preferences\n\n<!-- factory:first-mate-policy:start -->\n${FIRST_MATE_POLICY}\n<!-- factory:first-mate-policy:end -->\n\n${odd.trim()}\n`);
  });

  it("does not trust a block with a missing end, and adds a whole one instead", () => {
    const text = withPolicy("<!-- factory:first-mate-policy:start -->\n- half a block\n");
    expect(text).toContain(FIRST_MATE_POLICY);
    expect(text).toContain("<!-- factory:first-mate-policy:end -->");
  });
});

describe("what the first mate is told it may not do", () => {
  const rule = (needle: string) => FIRST_MATE_POLICY.split("\n").find((l) => l.includes(needle)) ?? "";

  it("leaves the review gate and the pull request registration to the web app, so no worker is nudged twice", () => {
    const line = rule("/no-mistakes");
    expect(line).toContain("The web app starts every worker");
    expect(line).toContain("Do not send a worker /no-mistakes");
    expect(line).toContain("do not run fm-pr-check.sh");
  });

  it("forbids making a backlog, which is how a first mate would hold a question", () => {
    const line = rule("backlog");
    expect(line).toContain("no fm-captain-hold.sh hold");
    expect(line).toContain("no tasks-axi");
    expect(line).toContain("data/backlog.md");
  });

  it("keeps every other rule: housekeeping only, no answers for the captain, no merging, no spawning, a reply to every note", () => {
    for (const needle of ["Housekeeping only", "Never answer a worker's needs-decision", "Never merge, push", "Do not spawn", "Reply to every note"]) {
      expect(rule(needle), needle).not.toBe("");
    }
  });
});

describe("prepare", () => {
  it("writes the policy and opts the home out of firstmate's headless host, and keeps what was already in captain.md", async () => {
    const { primary, file } = await setup();
    await mkdir(file("data"), { recursive: true });
    await writeFile(file("data", "captain.md"), "- Likes short answers.\n");
    await primary.prepare();
    const text = await readFile(file("data", "captain.md"), "utf8");
    expect(text).toContain(FIRST_MATE_POLICY);
    expect(text).toContain("- Likes short answers.");
    expect((await stat(file("config", "supervision-host-off"))).isFile()).toBe(true);
    // A backlog the first mate creates must not make firstmate refuse the web app's workers, and it is turned off before the first mate runs.
    expect(await readFile(file("config", "backlog-backend"), "utf8")).toBe("manual\n");
    const before = (await stat(file("data", "captain.md"))).mtimeMs;
    await new Promise((r) => setTimeout(r, 30));
    await primary.prepare();
    expect(await readFile(file("data", "captain.md"), "utf8")).toBe(text);
    // Nothing changed, so the file was not written again: the first mate may be editing it.
    expect((await stat(file("data", "captain.md"))).mtimeMs).toBe(before);
  });
});

describe("ensureRunning", () => {
  it("starts the window the way firstmate's lab does, waits for session start, and types the first instruction", async () => {
    const { primary, tmux } = await setup();
    const status = await primary.ensureRunning();
    expect(status.state).toBe("running");
    const launch = tmux.of("new-session")[0] ?? [];
    expect(launch.slice(0, 6)).toEqual(["new-session", "-d", "-s", "firstmate", "-n", "main"]);
    for (const pair of [["-e", "FM_HOME=" + (await primaryHome(primary))], ["-e", "TMUX_TMPDIR=/t"], ["-e", "NM_HOME=/nm"], ["-e", "FM_BACKEND=tmux"], ["-e", "FM_SESSION_START_TIMEOUT=170"], ["-e", "FM_SESSION_START_ENDPOINT_TIMEOUT=3"], ["-c", "/fm"]]) {
      expect(launch.join(" ")).toContain(pair.join(" "));
    }
    expect(launch.slice(-9)).toEqual(["claude", "--setting-sources", "project,local", "--model", "sonnet", "--effort", "medium", "--permission-mode", "auto"]);
    expect(tmux.of("set-option")[0]).toEqual(["set-option", "-w", "-t", "firstmate:main", "remain-on-exit", "on"]);
    expect(tmux.typed).toEqual([FIRST_INSTRUCTION]);
    expect(tmux.keys).toEqual(["Enter"]);
  });

  it("starts a window in the session that is already there, because workers keep theirs in it", async () => {
    const { primary, tmux } = await setup();
    tmux.session = true;
    tmux.windows.set("fm-w-0a1b2c3d-plan", { dead: false });
    await primary.ensureRunning();
    expect(tmux.of("new-window")).toHaveLength(1);
    expect(tmux.of("new-window")[0]?.slice(0, 5)).toEqual(["new-window", "-d", "-t", "firstmate:", "-n"]);
    expect(tmux.of("new-session")).toEqual([]);
  });

  it("types the first instruction once for each run of the process, and again for a new process", async () => {
    const { primary, tmux, startsLike, file } = await setup();
    await primary.ensureRunning();
    await primary.ensureRunning();
    await primary.ensureRunning();
    expect(tmux.typed).toEqual([FIRST_INSTRUCTION]);
    expect(tmux.of("new-session")).toHaveLength(1);
    expect(await readFile(file("state", ".factory-first-instruction"), "utf8")).toBe("4242\n");

    // The process was replaced, as when the first mate exited and was started again.
    await startsLike("5151")();
    await primary.ensureRunning();
    expect(tmux.typed).toEqual([FIRST_INSTRUCTION, FIRST_INSTRUCTION]);
  });

  it("closes a window whose process has exited and starts a new one", async () => {
    const { primary, tmux } = await setup();
    tmux.session = true;
    tmux.windows.set("main", { dead: true });
    await primary.ensureRunning();
    expect(tmux.of("kill-window")[0]).toEqual(["kill-window", "-t", "firstmate:main"]);
    expect(tmux.of("new-window")).toHaveLength(1);
    expect(tmux.windows.get("main")?.dead).toBe(false);
  });

  it("clears a session-start marker left by an earlier run before it starts, so it does not wait on the old one", async () => {
    const { primary, tmux, file } = await setup({ ready: null });
    await writeFile(file("state", ".session-start-complete"), "old\n");
    tmux.onLaunch = null; // the new process has not finished its session start
    const status = await primary.ensureRunning();
    expect(await stat(file("state", ".session-start-complete")).then(() => true, () => false)).toBe(false);
    expect(tmux.typed).toEqual([]);
    expect(status.state).toBe("starting");
  });

  it("leaves a dialog for the person and types nothing until it has gone", async () => {
    const { primary, tmux, startsLike } = await setup();
    tmux.onLaunch = null;
    tmux.pane = TRUST;
    const stopped = await primary.ensureRunning();
    expect(stopped.state).toBe("needs-you");
    expect(stopped.dialog?.options.map((o) => o.label)).toEqual(["No, exit", "Yes, I trust this folder"]);
    expect(tmux.typed).toEqual([]);

    // The person answered it, and session start finished.
    tmux.pane = "";
    await startsLike("4242")();
    const running = await primary.ensureRunning();
    expect(running.state).toBe("running");
    expect(tmux.typed).toEqual([FIRST_INSTRUCTION]);
  });

  it("does not type into a dialog even when session start has finished, as when a permission prompt comes up", async () => {
    const { primary, tmux } = await setup();
    tmux.pane = TRUST; // session start finishes on launch, and a question is on screen too
    const status = await primary.ensureRunning();
    expect(status.state).toBe("needs-you");
    expect(tmux.typed).toEqual([]);
  });

  it("stops waiting for session start as soon as a dialog comes up, instead of waiting out the whole time", async () => {
    let sleeps = 0;
    const { primary, tmux } = await setup({ ready: null, startTimeoutMs: 5000, onSleep: () => void sleeps++ });
    tmux.onLaunch = null;
    const original = tmux.exec;
    tmux.exec = async (file, args, opts) => {
      if (args[0] === "capture-pane" && sleeps >= 1) tmux.pane = TRUST; // the dialog appears after the first wait
      return original(file, args, opts);
    };
    (primary as unknown as { deps: { exec: typeof tmux.exec } }).deps.exec = tmux.exec;
    await primary.ensureRunning();
    expect(sleeps).toBeLessThanOrEqual(2);
    expect(tmux.typed).toEqual([]);
  });

  it("gives up waiting for session start after a while, says it is starting, and types when it has finished on the next call", async () => {
    const { primary, tmux, startsLike } = await setup({ startTimeoutMs: 30, ready: null });
    tmux.onLaunch = null;
    const first = await primary.ensureRunning();
    expect(first.state).toBe("starting");
    expect(tmux.typed).toEqual([]);
    await startsLike("4242")();
    await primary.ensureRunning();
    expect(tmux.typed).toEqual([FIRST_INSTRUCTION]);
  });

  it("does not type when the process cannot be identified, and says what it could not do when tmux fails", async () => {
    const { primary, tmux, file } = await setup();
    tmux.onLaunch = async () => {
      await writeFile(file("state", ".session-start-complete"), "x\n"); // finished, but no lock
    };
    await primary.ensureRunning();
    expect(tmux.typed).toEqual([]);

    const broken = await setup();
    broken.tmux.failing.add("new-session");
    await expect(broken.primary.ensureRunning()).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("Could not start") });

    const mute = await setup();
    mute.tmux.failing.add("send-keys");
    await expect(mute.primary.ensureRunning()).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("Could not type") });
  });

  it("does not type when the lock file does not name a process", async () => {
    const { primary, tmux, file } = await setup();
    tmux.onLaunch = async () => {
      await writeFile(file("state", ".lock"), "not-a-pid\n");
      await writeFile(file("state", ".session-start-complete"), "x\n");
    };
    await primary.ensureRunning();
    expect(tmux.typed).toEqual([]);
  });

  it("says what it could not do when only the Enter key fails, and does not remember an instruction it did not finish", async () => {
    const { primary, tmux, file } = await setup();
    tmux.failWhen = (args) => args[0] === "send-keys" && args[args.length - 1] === "Enter";
    await expect(primary.ensureRunning()).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("Could not press Enter") });
    expect(await stat(file("state", ".factory-first-instruction")).then(() => true, () => false)).toBe(false);
  });

  it("types nothing when the process exits as soon as it starts, and reports it as off", async () => {
    const { primary, tmux, startsLike } = await setup();
    tmux.onLaunch = async (args) => {
      await startsLike("4242")();
      void args;
      for (const w of tmux.windows.values()) w.dead = true;
    };
    const status = await primary.ensureRunning();
    expect(status.state).toBe("off");
    expect(tmux.typed).toEqual([]);
  });

  it("runs one at a time, so two calls at once start one window and type once", async () => {
    const { primary, tmux } = await setup();
    await Promise.all([primary.ensureRunning(), primary.ensureRunning(), primary.ensureRunning()]);
    expect(tmux.of("new-session")).toHaveLength(1);
    expect(tmux.typed).toEqual([FIRST_INSTRUCTION]);
  });
});

/** The home path as the primary was given it. */
async function primaryHome(primary: FirstMatePrimary): Promise<string> {
  return (primary as unknown as { deps: { fmHome: string } }).deps.fmHome;
}

describe("status", () => {
  it("is off with no window, starting while the window is not ready, running when it can take a note, and needs-you at a dialog", async () => {
    const { primary, tmux, ref } = await setup({ ready: null });
    expect((await primary.status()).state).toBe("off");
    tmux.session = true;
    tmux.windows.set("main", { dead: false });
    expect((await primary.status()).state).toBe("starting");
    ref.ready = { ...LIVE, can_receive: "unknown" };
    expect((await primary.status()).state).toBe("starting");
    ref.ready = LIVE;
    expect((await primary.status()).state).toBe("running");
    tmux.pane = TRUST;
    expect((await primary.status()).state).toBe("needs-you");
    tmux.windows.set("main", { dead: true });
    expect((await primary.status()).state).toBe("off");
  });
});

describe("stop", () => {
  it("asks Claude Code to exit, waits for the window to end, and closes it", async () => {
    const { primary, tmux } = await setup();
    await primary.ensureRunning();
    tmux.typed.length = 0;
    await primary.stop();
    expect(tmux.typed).toEqual(["/exit"]);
    expect(tmux.of("kill-window").at(-1)).toEqual(["kill-window", "-t", "firstmate:main"]);
    expect(tmux.windows.has("main")).toBe(false);
  });

  it("waits until the process has exited before it closes the window", async () => {
    const { primary, tmux } = await setup();
    await primary.ensureRunning();
    tmux.exitAfterListings = 3;
    tmux.calls.length = 0;
    await primary.stop();
    const kill = tmux.calls.findIndex((c) => c[0] === "kill-window");
    const listingsBefore = tmux.calls.slice(0, kill).filter((c) => c[0] === "list-windows").length;
    // One look to find the window, and then it looks again until the process has gone.
    expect(listingsBefore).toBeGreaterThanOrEqual(1 + 3);
  });

  it("closes the window at once when it is stopped at a dialog, without typing into it", async () => {
    const { primary, tmux } = await setup();
    tmux.session = true;
    tmux.windows.set("main", { dead: false });
    tmux.pane = TRUST;
    await primary.stop();
    expect(tmux.typed).toEqual([]);
    expect(tmux.windows.has("main")).toBe(false);
  });

  it("closes the window if Claude Code has not exited in time, and does nothing when there is no window", async () => {
    const { primary, tmux } = await setup();
    tmux.session = true;
    tmux.windows.set("main", { dead: false });
    const type = tmux.exec;
    tmux.exec = async (file, args, opts) => {
      // ignore /exit: the process keeps running
      if (args[0] === "send-keys" && args[args.length - 1] === "/exit") return { code: 0, stdout: "", stderr: "" };
      return type(file, args, opts);
    };
    (primary as unknown as { deps: { exec: typeof tmux.exec } }).deps.exec = tmux.exec;
    await primary.stop();
    expect(tmux.windows.has("main")).toBe(false);

    const idle = await setup();
    await idle.primary.stop();
    expect(idle.tmux.of("kill-window")).toEqual([]);
    expect(idle.tmux.typed).toEqual([]);
  });
});

describe("pressing keys and answering its dialogs", () => {
  it("presses only Down, Up and Enter, in the first mate's window", async () => {
    const { primary, tmux } = await setup();
    await primary.pressKey("Down");
    await primary.pressKey("Enter");
    expect(tmux.keys).toEqual(["Down", "Enter"]);
    for (const key of ["C-c", "Escape", "y"]) await expect(primary.pressKey(key as never)).rejects.toMatchObject({ code: "mission-failed" });
    expect(tmux.keys).toEqual(["Down", "Enter"]);
    tmux.failing.add("send-keys");
    await expect(primary.pressKey("Up")).rejects.toMatchObject({ code: "mission-failed" });
  });

  it("chooses an option of the dialog it is stopped at, checking the screen after each key, and names it the first mate's screen when it changed", async () => {
    const { primary, tmux } = await setup();
    tmux.session = true;
    tmux.windows.set("main", { dead: false });
    let selected = 0;
    const draw = () => (TRUST.split("\n").map((l) => (l === " ❯ No, exit" ? (selected === 0 ? l : "   No, exit") : l === "   Yes, I trust this folder" ? (selected === 1 ? " ❯ Yes, I trust this folder" : l) : l)).join("\n"));
    tmux.pane = draw();
    tmux.onKey = (key) => {
      if (key === "Down") selected = 1;
      tmux.pane = key === "Enter" ? "trusted" : draw();
    };
    const dialog = await primary.screen();
    await primary.answerScreen(dialog?.id ?? "", "Yes, I trust this folder");
    expect(tmux.keys).toEqual(["Down", "Enter"]);

    await expect(primary.answerScreen(dialog?.id ?? "", "Yes, I trust this folder")).rejects.toMatchObject({ message: expect.stringContaining("first mate's screen has changed") });
    expect(tmux.keys).toEqual(["Down", "Enter"]);
  });

  it("presses Enter once when two answers are sent at the same moment", async () => {
    const { primary, tmux } = await setup();
    tmux.session = true;
    tmux.windows.set("main", { dead: false });
    let selected = 0;
    const draw = () => TRUST.split("\n").map((l) => (l.includes("No, exit") ? (selected === 0 ? " ❯ No, exit" : "   No, exit") : l.includes("Yes, I trust") ? (selected === 1 ? " ❯ Yes, I trust this folder" : "   Yes, I trust this folder") : l)).join("\n");
    tmux.pane = draw();
    tmux.onKey = (key) => {
      if (key === "Down") selected = 1;
      tmux.pane = key === "Enter" ? "trusted" : draw();
    };
    const id = (await primary.screen())?.id ?? "";
    const results = await Promise.allSettled([primary.answerScreen(id, "Yes, I trust this folder"), primary.answerScreen(id, "Yes, I trust this folder")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(tmux.keys.filter((k) => k === "Enter")).toHaveLength(1);
  });

  it("has no dialog to show when the window cannot be read", async () => {
    const { primary } = await setup();
    expect(await primary.screen()).toBeNull();
  });
});
