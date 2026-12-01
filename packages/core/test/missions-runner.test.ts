import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  ClaudeLoginReader,
  FactoryError,
  FactoryHome,
  FirstmateRunner,
  FirstmateScripts,
  SNAPSHOT_TIMEOUT_MS,
  SPAWN_TIMEOUT_MS,
  TEARDOWN_TIMEOUT_MS,
  execFailure,
  type ExecFn,
  type GatePrep,
  type PreflightCheck,
  type Project,
  cleanOutput,
  fillBrief,
  firstmateHome,
  missionEnv,
  nmHome,
  nodeExec,
  projectCloneDir,
  saveProject,
  setLocalPath,
  tmuxDir,
  updateMissionsSettings,
} from "../src";
import { type FakeFirstmate, fakeFirstmate, testPath } from "./fake-firstmate";
import { readFixture } from "./fixtures";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const sh = promisify(execFile);
const noSleep = async () => undefined;

async function setup(sleep: (ms: number) => Promise<void> = noSleep) {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  const fake = await fakeFirstmate(base);

  // A real local checkout to clone from, with an origin remote.
  const checkout = path.join(base, "code", "acme-web");
  await mkdir(checkout, { recursive: true });
  await sh("git", ["-C", checkout, "init", "-q", "-b", "main"]);
  await writeFile(path.join(checkout, "README.md"), "hello\n");
  await sh("git", ["-C", checkout, "add", "."]);
  await sh("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init"]);
  await sh("git", ["-C", checkout, "remote", "add", "origin", "git@github.com:acme/web.git"]);

  const project = await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await setLocalPath(home, "acme-web", checkout);
  // Workers are raw-command stand-ins here, so no real agent and no consent is needed.
  await updateMissionsSettings(home, { harness: "stub-worker.sh {id}" });

  const runner = new FirstmateRunner({
    home,
    root: fake.root,
    env: { PATH: testPath(fake.bin), HOME: base },
    tmuxDir: path.join(base, "tmux"), // inside the temp folder, so nothing is left in /tmp
    sleep,
  });
  return { base, home, fake, project, runner, checkout };
}

const req = (project: Project, over: Partial<{ role: "plan" | "build"; task: string }> = {}) => ({
  task: "w-0a1b2c3d-build",
  role: "build" as const,
  project,
  taskText: "Add OAuth login to the web app.",
  specText: "Use the existing auth module.",
  ...over,
});

describe("mission environment", () => {
  it("gives firstmate its own home and tmux server and never the user's tmux", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const env = missionEnv(home, { PATH: "/bin", TMUX: "/private/tmp/tmux-501/default,1,0", TMUX_PANE: "%1", HOME: "/h" });
    expect(env.FM_HOME).toBe(firstmateHome(home));
    expect(env.FM_HOME).toBe(home.resolve(".local", "fm-home"));
    expect(env.TMUX_TMPDIR).toBe(tmuxDir(home));
    expect(tmuxDir(home)).toMatch(/^\/tmp\/sf-tmux-[0-9a-f]{8}$/);
    expect(env.TMUX).toBeUndefined();
    expect(env.TMUX_PANE).toBeUndefined();
    expect(env.NO_MISTAKES_TELEMETRY).toBe("off");
    // Workers inherit this, so their no-mistakes runs use the factory's own home and daemon, not the user's.
    expect(env.NM_HOME).toBe(nmHome(home));
    expect(env.NM_HOME).toBe(home.resolve(".local", "nm-home"));
    expect(env.PATH).toBe("/bin");
    expect(env.HOME).toBe("/h");
  });
});

describe("brief placeholders", () => {
  it("fills both by position and never re-reads the text it inserted", () => {
    const template = "## Captain's intent\n{TASK}\n\n## Firstmate spec\n{FIRSTMATE_SPEC}\n";
    const out = fillBrief(template, "ask with {FIRSTMATE_SPEC} and $& and $1", "spec");
    expect(out).toBe("## Captain's intent\nask with {FIRSTMATE_SPEC} and $& and $1\n\n## Firstmate spec\nspec\n");
  });

  it("refuses a template that lost its placeholders", () => {
    expect(() => fillBrief("# nothing here", "a", "b")).toThrow(/placeholders/);
    expect(() => fillBrief("{TASK} only", "a", "b")).toThrow(/placeholders/);
  });
});

describe("script output", () => {
  it("drops the supervisor banners and ANSI codes from messages", () => {
    const noisy = "WATCHER DOWN - SUPERVISION IS OFF\nWARNING: watcher still down (same stale episode)\n\u001b[31merror: real problem\u001b[0m\n";
    expect(cleanOutput(noisy)).toBe("error: real problem");
    expect(cleanOutput("a\nb\nc\nd\ne")).toBe("c | d | e");
    expect(cleanOutput("x".repeat(1000)).length).toBe(400);
  });

  it("drops the guard's advice about unread wake records, so it never reads as the reason for a failure", () => {
    // The guard's own text (bin/fm-guard.sh). It is for the supervisor, and a person who reads it goes looking for a wake queue to drain.
    const advice = "WARNING: queued wakes pending - drain them with bin/fm-wake-drain.sh before anything else.";
    const held = "NOTICE: wake rows held by the live supervision branch - it presents and acknowledges them; do not drain them from here.";
    expect(cleanOutput(`${advice}\nerror: real problem\n`)).toBe("error: real problem");
    expect(cleanOutput(`${held}\nerror: real problem\n`)).toBe("error: real problem");
  });
});

describe("preflight", () => {
  it("passes when everything is there and says how to fix what is not", async () => {
    const { base, home, fake } = await setup();
    // A PATH that holds the four tools as stand-ins and nothing else. What is found and what is missing then cannot depend on what the
    // machine has installed: a CI runner has tmux and jq, and a minimal machine has neither.
    const only = path.join(base, "only-bin");
    await mkdir(only);
    for (const tool of ["tmux", "treehouse", "jq", "git"]) {
      await writeFile(path.join(only, tool), "#!/bin/sh\nexit 0\n");
      await chmod(path.join(only, tool), 0o755);
    }
    const runner = new FirstmateRunner({ home, root: fake.root, env: { PATH: only, HOME: base }, tmuxDir: path.join(base, "tmux"), sleep: noSleep });

    const ok = await runner.preflight();
    expect(ok.filter((c) => c.required && !c.ok)).toEqual([]);
    expect(ok.map((c) => c.id)).toEqual(expect.arrayContaining(["firstmate", "tmux", "treehouse", "jq", "git", "harness"]));

    const hints: Record<string, string> = {
      tmux: "brew install tmux",
      treehouse: "go install github.com/kunchenguid/treehouse/v3@latest",
      jq: "brew install jq",
      git: "Install git",
    };
    for (const [tool, hint] of Object.entries(hints)) {
      await rm(path.join(only, tool));
      const missing = (await runner.preflight()).find((c) => c.id === tool);
      expect(missing, tool).toMatchObject({ ok: false, required: true });
      expect(missing?.detail, tool).toContain(hint);
      // Only the one that was taken away is reported missing.
      expect((await runner.preflight()).filter((c) => c.required && !c.ok).map((c) => c.id), tool).toEqual([tool]);
      await writeFile(path.join(only, tool), "#!/bin/sh\nexit 0\n");
      await chmod(path.join(only, tool), 0o755);
    }
  });

  it("reports a firstmate that is not cloned and points at the setup command", async () => {
    const { base, home, fake } = await setup();
    const runner = new FirstmateRunner({ home, root: path.join(home.root, "nowhere"), env: { PATH: testPath(fake.bin) }, tmuxDir: path.join(base, "tmux"), sleep: noSleep });
    const check = (await runner.preflight()).find((c) => c.id === "firstmate");
    expect(check).toMatchObject({ ok: false });
    expect(check?.detail).toContain("factory missions setup");
  });

  it("compares an existing firstmate clone with the commit the adapter was verified against", async () => {
    const { base, home, fake } = await setup();
    const env = { PATH: testPath(fake.bin), HOME: base };
    const make = (pinned?: string) =>
      new FirstmateRunner({ home, root: fake.root, env, tmuxDir: path.join(base, "tmux"), pinned, sleep: noSleep });

    // The fake firstmate is not a git checkout, so there is nothing to compare and no version check.
    expect((await make().preflight()).some((c) => c.id === "firstmate-version")).toBe(false);

    await sh("git", ["-C", fake.root, "init", "-q", "-b", "main"]);
    await sh("git", ["-C", fake.root, "add", "."]);
    await sh("git", ["-C", fake.root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "x"]);
    const sha = (await sh("git", ["-C", fake.root, "rev-parse", "HEAD"])).stdout.trim();

    const ok = (await make(sha.slice(0, 8)).preflight()).find((c) => c.id === "firstmate-version");
    expect(ok).toMatchObject({ ok: true, required: false });

    const drift = (await make("2f000eb4").preflight()).find((c) => c.id === "firstmate-version");
    expect(drift).toMatchObject({ ok: false, required: false });
    expect(drift?.detail).toContain(`firstmate is at ${sha.slice(0, 8)}`);
    expect(drift?.detail).toContain("verified against 2f000eb4");
    // A different commit never blocks missions: it is only called out.
    expect((await make("2f000eb4").preflight()).filter((c) => c.required && !c.ok)).toEqual([]);
  });

  it("requires explicit consent before a real agent such as claude is used", async () => {
    const { home, runner } = await setup();
    await updateMissionsSettings(home, { harness: "claude" });
    const checks = await runner.preflight();
    expect(checks.find((c) => c.id === "real-workers")).toMatchObject({ ok: false, required: true });
    expect(checks.find((c) => c.id === "claude")).toMatchObject({ ok: false }); // not on the test PATH

    await updateMissionsSettings(home, { real_workers_confirmed: true });
    expect((await runner.preflight()).find((c) => c.id === "real-workers")).toMatchObject({ ok: true });
  });
});

describe("dispatch", () => {
  it("refuses to launch a real agent until the user has said yes", async () => {
    const { home, runner, project, fake } = await setup();
    await updateMissionsSettings(home, { harness: "claude" });
    await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "missions-not-confirmed" });
    expect(await fake.calls(runner.fmHome)).toEqual([]);

    // It says where to turn them on, and the place it names is one that can: the Settings screen can only turn them off.
    const err = await runner.dispatch(req(project)).catch((e) => e);
    expect(err.message).toContain("Review and enable on the Pipeline page");
    expect(err.message).toContain("`factory missions enable-real-workers --yes`");
    expect(err.message).not.toContain("Missions settings");

    await updateMissionsSettings(home, { real_workers_confirmed: true });
    await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "missions-unavailable", message: expect.stringContaining("claude") });
    expect(await fake.calls(runner.fmHome)).toEqual([]);
  });

  it("blocks when a required tool is missing, before touching anything", async () => {
    const { runner, project, fake } = await setup();
    await rm(path.join(fake.bin, "treehouse"));
    await expect(runner.dispatch(req(project))).rejects.toMatchObject({
      code: "missions-unavailable",
      message: expect.stringContaining("go install github.com/kunchenguid/treehouse/v3@latest"),
    });
    await expect(stat(runner.fmHome)).rejects.toThrow();
  });

  it("scaffolds the brief, fills it, and spawns a build worker with the right arguments", async () => {
    const { runner, project, fake } = await setup();
    const result = await runner.dispatch(req(project));
    expect(result).toEqual({ task: "w-0a1b2c3d-build", window: "firstmate:fm-w-0a1b2c3d-build", worktree: "/tmp/work tree/w-0a1b2c3d-build" });

    const calls = await fake.calls(runner.fmHome);
    expect(calls.map((c) => c[0])).toEqual(["fm-brief.sh", "fm-spawn.sh"]);
    expect(calls[0]).toEqual(["fm-brief.sh", "w-0a1b2c3d-build", "acme-web", "--mode", "no-mistakes", "--base-branch", "main"]);
    const projectDir = path.join(runner.fmHome, "projects", "acme-web");
    expect(calls[1]).toEqual([
      "fm-spawn.sh", "w-0a1b2c3d-build", projectDir,
      "--mode", "no-mistakes", "--yolo", "off", "--harness", "stub-worker.sh {id}", "--base-branch", "main",
    ]);

    const brief = await readFile(path.join(runner.fmHome, "data", "w-0a1b2c3d-build", "brief.md"), "utf8");
    expect(brief).toContain("Add OAuth login to the web app.");
    expect(brief).toContain("Use the existing auth module.");
    expect(brief).not.toMatch(/\{TASK\}|\{FIRSTMATE_SPEC\}/);
  });

  it("works from a clone in firstmate's home whose origin is the real remote, and leaves the user's checkout alone", async () => {
    const { runner, project, checkout } = await setup();
    await runner.dispatch(req(project));
    const clone = path.join(runner.fmHome, "projects", "acme-web");
    expect((await sh("git", ["-C", clone, "remote", "get-url", "origin"])).stdout.trim()).toBe("git@github.com:acme/web.git");
    expect((await sh("git", ["-C", clone, "log", "--oneline"])).stdout).toContain("init");
    expect((await sh("git", ["-C", checkout, "status", "--porcelain"])).stdout).toBe("");

    // A second dispatch reuses the clone instead of cloning again.
    await writeFile(path.join(clone, "marker"), "kept");
    await runner.dispatch(req(project, { task: "w-0a1b2c3d-plan", role: "plan" }));
    expect(await readFile(path.join(clone, "marker"), "utf8")).toBe("kept");
  });

  describe("never removes what it did not create", () => {
    it("leaves a folder with files in it alone when the project clone cannot go there, and starts nothing", async () => {
      const { runner, project, fake } = await setup();
      const dest = path.join(runner.fmHome, "projects", "acme-web");
      await mkdir(dest, { recursive: true });
      await writeFile(path.join(dest, "notes.txt"), "not a checkout, but not ours to delete");

      await expect(runner.dispatch(req(project))).rejects.toMatchObject({
        code: "mission-failed",
        message: expect.stringContaining("is not a git checkout"),
      });
      expect(await readFile(path.join(dest, "notes.txt"), "utf8")).toBe("not a checkout, but not ours to delete");
      expect(await fake.calls(runner.fmHome)).toEqual([]);
    });

    it("leaves a file in the way alone", async () => {
      const { runner, project } = await setup();
      const dest = path.join(runner.fmHome, "projects", "acme-web");
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, "a file where a folder should be");
      await expect(runner.dispatch(req(project))).rejects.toMatchObject({ message: expect.stringContaining("not a folder") });
      expect(await readFile(dest, "utf8")).toBe("a file where a folder should be");
    });

    it("keeps an empty folder that was already there when the clone fails, and removes one it made itself", async () => {
      const { base, home, runner, project } = await setup();
      await setLocalPath(home, "acme-web", path.join(base, "no-such-checkout")); // makes `git clone` fail

      const dest = path.join(runner.fmHome, "projects", "acme-web");
      await mkdir(dest, { recursive: true }); // empty, made by someone else
      await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "mission-failed" });
      expect((await stat(dest)).isDirectory()).toBe(true);
      expect(await readdir(dest)).toEqual([]);

      await rm(dest, { recursive: true });
      await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "mission-failed" });
      await expect(stat(dest)).rejects.toThrow(); // the clone made it, so the failed clone takes it away again
    });

    it("keeps a task folder that already existed when a spawn is refused", async () => {
      const { runner, project } = await setup();
      const taskDir = path.join(runner.fmHome, "data", "w-0a1b2c3d-build");
      await mkdir(taskDir, { recursive: true });
      await writeFile(path.join(taskDir, "report.md"), "belongs to an earlier attempt");
      await writeFile(path.join(runner.fmHome, "spawn-fail"), "").catch(async () => {
        await mkdir(runner.fmHome, { recursive: true });
        await writeFile(path.join(runner.fmHome, "spawn-fail"), "");
      });

      await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "mission-failed" });
      expect(await readFile(path.join(taskDir, "report.md"), "utf8")).toBe("belongs to an earlier attempt");
    });
  });

  it("spawns a scout without a delivery mode", async () => {
    const { runner, project, fake } = await setup();
    await runner.dispatch(req(project, { task: "w-0a1b2c3d-plan", role: "plan" }));
    const calls = await fake.calls(runner.fmHome);
    expect(calls[0]).toEqual(["fm-brief.sh", "w-0a1b2c3d-plan", "acme-web", "--scout", "--base-branch", "main"]);
    expect(calls[1]).toEqual([
      "fm-spawn.sh", "w-0a1b2c3d-plan", path.join(runner.fmHome, "projects", "acme-web"),
      "--scout", "--harness", "stub-worker.sh {id}", "--base-branch", "main",
    ]);
    expect(calls[1]).not.toContain("--mode");
    expect(calls[1]).not.toContain("--yolo");
  });

  it("maps the project's delivery mode onto firstmate's spelling", async () => {
    const { home, runner, fake } = await setup();
    const project = await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git", delivery_mode: "direct-pr" });
    await runner.dispatch(req(project));
    expect((await fake.calls(runner.fmHome))[0]).toContain("direct-PR");
  });

  it("keeps the tmux socket folder private and where it was told to", async () => {
    const { base, runner, project } = await setup();
    await runner.dispatch(req(project));
    expect((await stat(path.join(base, "tmux"))).mode & 0o777).toBe(0o700);
  });

  it("starts a build and a scout in auto mode by default, and either in bypass mode only when the user chose that", async () => {
    const { home, runner, project } = await setup();
    await runner.dispatch(req(project));
    const modeFile = path.join(runner.fmHome, "config", "claude-permission-mode");
    expect(await readFile(modeFile, "utf8")).toBe("auto\n");
    expect((await stat(path.join(runner.fmHome, "config", "fleet-ledger"))).isFile()).toBe(true); // ledger switch

    // With no file firstmate starts Claude in Bypass Permissions mode, which waits for a person to accept it the first time, so a scout is not left without one.
    await rm(modeFile);
    await runner.dispatch(req(project, { task: "w-0a1b2c3d-plan", role: "plan" }));
    expect(await readFile(modeFile, "utf8")).toBe("auto\n");

    await updateMissionsSettings(home, { permission_mode: "skip-permissions" });
    await runner.dispatch(req(project, { task: "w-0a1b2c3d-build2", role: "build" }));
    await expect(stat(modeFile)).rejects.toThrow();
    await runner.dispatch(req(project, { task: "w-0a1b2c3d-plan2", role: "plan" }));
    await expect(stat(modeFile)).rejects.toThrow();
  });

  it("cleans up after a refused spawn, ignores the banner in the message, and can be retried", async () => {
    const { runner, project } = await setup();
    await mkdir(runner.fmHome, { recursive: true });
    await writeFile(path.join(runner.fmHome, "spawn-fail"), "");

    const err = await runner.dispatch(req(project)).catch((e: Error) => e);
    expect(err).toMatchObject({ code: "mission-failed" });
    expect((err as Error).message).toBe("fm-spawn.sh failed: error: no free slot in the treehouse pool");
    await expect(stat(path.join(runner.fmHome, "data", "w-0a1b2c3d-build"))).rejects.toThrow();

    await rm(path.join(runner.fmHome, "spawn-fail"));
    await expect(runner.dispatch(req(project))).resolves.toMatchObject({ window: expect.any(String) });
  });

  /** A tmux that records what it is asked, and shows the text it is given as a window's screen. Returns a reader of the calls. */
  async function recordingTmux(bin: string, screen = "") {
    const log = path.join(bin, "tmux.log");
    await writeFile(path.join(bin, "tmux"), `#!/bin/sh\necho "$@" >> '${log}'\ncase "$1" in capture-pane) printf '%s\\n' '${screen}' ;; esac\nexit 0\n`);
    await chmod(path.join(bin, "tmux"), 0o755);
    return async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
  }

  it("closes the window a failed spawn leaves behind, and never the window of a task that has a record", async () => {
    const { runner, project, fake } = await setup();
    const calls = await recordingTmux(fake.bin);
    await mkdir(path.join(runner.fmHome, "state"), { recursive: true });
    await writeFile(path.join(runner.fmHome, "spawn-fail"), "");

    await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "mission-failed" });
    const killed = (await calls()).filter((c) => c.startsWith("kill-window"));
    expect(killed.length).toBeGreaterThan(0);
    expect(new Set(killed)).toEqual(new Set(["kill-window -t =firstmate:=fm-w-0a1b2c3d-build"])); // an exact name, never a guess at a prefix

    // A running worker has a record, so its window is not touched whatever happens to a try for the same task.
    await writeFile(path.join(runner.fmHome, "state", "w-0a1b2c3d-plan.meta"), "window=firstmate:fm-w-0a1b2c3d-plan\n");
    await expect(runner.dispatch(req(project, { task: "w-0a1b2c3d-plan", role: "plan" }))).rejects.toMatchObject({ code: "mission-failed" });
    expect((await calls()).filter((c) => c.startsWith("kill-window") && c.includes("fm-w-0a1b2c3d-plan"))).toEqual([]);
  });

  it("says the worktree pool is full when the window of the spawn that failed says so, and keeps the plain failure otherwise", async () => {
    const { runner, project, fake } = await setup();
    await mkdir(runner.fmHome, { recursive: true });
    await writeFile(path.join(runner.fmHome, "spawn-fail"), "");

    await recordingTmux(fake.bin, "all 16 worktrees are in use or dirty (max_trees = 16). Run treehouse status to see details");
    const full = await runner.dispatch(req(project)).catch((e: Error) => e);
    expect(full).toMatchObject({ code: "missions-unavailable" });
    expect((full as Error).message).toContain("All 16 worktrees are in use or dirty");
    expect((full as Error).message).toContain("max_trees = 16");

    await recordingTmux(fake.bin, "");
    await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "mission-failed" });
  });

  it("treats exit 75 as deferred, which is not a failure to report as one", async () => {
    const { runner, project } = await setup();
    await mkdir(runner.fmHome, { recursive: true });
    await writeFile(path.join(runner.fmHome, "spawn-defer"), "");
    await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "mission-deferred" });
  });

  it("retries when another spawn holds the home's lock, then gives up after a few tries", async () => {
    const { runner, project, fake } = await setup();
    await mkdir(runner.fmHome, { recursive: true });
    await writeFile(path.join(runner.fmHome, "spawn-locked-times"), "2");
    await expect(runner.dispatch(req(project))).resolves.toMatchObject({ window: expect.any(String) });
    expect((await fake.calls(runner.fmHome)).filter((c) => c[0] === "fm-spawn.sh")).toHaveLength(3);

    await rm(path.join(runner.fmHome, "data"), { recursive: true });
    await writeFile(path.join(runner.fmHome, "spawn-locked-times"), "99");
    await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("locked") });
    expect((await fake.calls(runner.fmHome)).filter((c) => c[0] === "fm-spawn.sh")).toHaveLength(3 + 10);
  });

  describe("when a teardown or another spawn holds the project's Treehouse lock", () => {
    // What fm-spawn.sh really prints (fixtures/fm-spawn.project-lock-refusal.txt), after the guard's advice about unread wake records,
    // which is how the refusal first reached a person. The advice is the guard's own text (bin/fm-guard.sh).
    const advice = "WARNING: queued wakes pending - drain them with bin/fm-wake-drain.sh before anything else.";
    const refusal = () =>
      readFixture("fm-spawn.project-lock-refusal.txt")
        .split("\n")
        .filter((l) => l !== "" && !l.startsWith("#"))
        .join("\n");
    const refuseTimes = async (fmHome: string, times: number) => {
      await mkdir(fmHome, { recursive: true });
      await writeFile(path.join(fmHome, "spawn-locked-stderr"), `${advice}\n${refusal()}\n`);
      await writeFile(path.join(fmHome, "spawn-locked-times"), String(times));
    };

    it("tries again, a little later each time, until the lock is free, and then starts the worker", async () => {
      const waits: number[] = [];
      const { runner, project, fake } = await setup(async (ms) => void waits.push(ms));
      await refuseTimes(runner.fmHome, 3);

      await expect(runner.dispatch(req(project))).resolves.toMatchObject({ window: expect.any(String) });
      expect((await fake.calls(runner.fmHome)).filter((c) => c[0] === "fm-spawn.sh")).toHaveLength(4);
      expect(waits).toEqual([1500, 3000, 4500]);
    });

    it("waits about a minute in all, then says nothing was started, without the guard's advice, and can be tried again", async () => {
      const waits: number[] = [];
      const { runner, project, fake } = await setup(async (ms) => void waits.push(ms));
      await refuseTimes(runner.fmHome, 99);

      const err = await runner.dispatch(req(project)).catch((e: Error) => e);
      expect(err).toMatchObject({ code: "mission-failed" });
      const message = (err as Error).message;
      expect(message).toContain("another Treehouse slot allocation or return is in progress");
      expect(message).toContain("Nothing was started, so starting it again is safe");
      expect(message).not.toMatch(/wake/i);
      expect(waits).toEqual([1500, 3000, 4500, 6000, 7500, 9000, 10_000, 10_000, 10_000]);
      expect(waits.reduce((sum, ms) => sum + ms, 0)).toBe(61_500);
      expect((await fake.calls(runner.fmHome)).filter((c) => c[0] === "fm-spawn.sh")).toHaveLength(10);
      await expect(stat(path.join(runner.fmHome, "data", "w-0a1b2c3d-build"))).rejects.toThrow();

      await rm(path.join(runner.fmHome, "spawn-locked-times"));
      await expect(runner.dispatch(req(project))).resolves.toMatchObject({ window: expect.any(String) });
    });

    it("also waits out the other refusals that mean the same thing, and never one that does not", async () => {
      const sayings = [
        "error: this home's task set is locked by a forced teardown; refusing to create task w-0a1b2c3d-build rather than racing it",
        "error: this home's task set is locked by another operation; refusing to create task w-0a1b2c3d-build rather than racing it",
        "error: another spawn or cleanup holds the shared project lock for /x/projects/demo; refusing to race its capacity admission",
      ];
      for (const saying of sayings) {
        const { runner, project, fake } = await setup();
        await mkdir(runner.fmHome, { recursive: true });
        await writeFile(path.join(runner.fmHome, "spawn-locked-stderr"), `${saying}\n`);
        await writeFile(path.join(runner.fmHome, "spawn-locked-times"), "1");
        await expect(runner.dispatch(req(project))).resolves.toMatchObject({ window: expect.any(String) });
        expect((await fake.calls(runner.fmHome)).filter((c) => c[0] === "fm-spawn.sh")).toHaveLength(2);
      }

      // A refusal that is not about a lock is reported at once, not retried.
      const { runner, project, fake } = await setup();
      await mkdir(runner.fmHome, { recursive: true });
      await writeFile(path.join(runner.fmHome, "spawn-fail"), "");
      await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "mission-failed" });
      expect((await fake.calls(runner.fmHome)).filter((c) => c[0] === "fm-spawn.sh")).toHaveLength(1);
    });
  });

  it("never runs two spawns at once on one home", async () => {
    const { runner, project } = await setup();
    await Promise.all([
      runner.dispatch(req(project, { task: "w-aaaaaaaa-build" })),
      runner.dispatch(req(project, { task: "w-bbbbbbbb-build" })),
      runner.dispatch(req(project, { task: "w-cccccccc-build" })),
    ]);
    const order = (await readFile(path.join(runner.fmHome, "spawn-order.log"), "utf8")).trim().split("\n");
    expect(order).toEqual(["start", "end", "start", "end", "start", "end"]);
  });

  it("rejects a task id that could be used to reach outside the task folders", async () => {
    const { runner, project } = await setup();
    for (const task of ["../escape", "a/b", "UPPER", ""]) {
      await expect(runner.dispatch(req(project, { task }))).rejects.toMatchObject({ message: expect.stringContaining("Invalid task id") });
    }
  });

  it("needs a checkout on this machine", async () => {
    const { home, runner } = await setup();
    const orphan = await saveProject(home, { name: "orphan", remote: "r" });
    await expect(runner.dispatch(req(orphan))).rejects.toMatchObject({ code: "project-invalid" });
  });
});

describe("retiring a task", () => {
  const PLAN = "w-0a1b2c3d-plan";

  it("tears the task down by force, sets its folder aside with every file in it, and lets the same task be dispatched again", async () => {
    const { runner, project, fake, home } = await setup();
    await runner.dispatch(req(project, { task: PLAN, role: "plan" }));
    const dir = path.join(runner.fmHome, "data", PLAN);
    await writeFile(path.join(dir, "report.md"), "# What the old scout wrote\n");

    // The brief is written once: a second dispatch over the same folder is refused, and the folder is left as it was.
    await expect(runner.dispatch(req(project, { task: PLAN, role: "plan" }))).rejects.toMatchObject({ code: "mission-failed" });
    expect(await readFile(path.join(dir, "report.md"), "utf8")).toBe("# What the old scout wrote\n");

    await runner.retire(PLAN);
    expect((await fake.calls(runner.fmHome)).filter((c) => c[0] === "fm-teardown.sh")).toEqual([["fm-teardown.sh", PLAN, "--force"]]);
    await expect(stat(dir)).rejects.toThrow();

    const aside = await readdir(home.resolve(".local", "replaced-tasks"));
    expect(aside).toHaveLength(1);
    expect(aside[0]).toMatch(new RegExp(`^${PLAN}-\\d{4}-\\d{2}-\\d{2}T`));
    const kept = home.resolve(".local", "replaced-tasks", aside[0] as string);
    expect(await readFile(path.join(kept, "report.md"), "utf8")).toBe("# What the old scout wrote\n");
    expect(await readdir(kept)).toEqual(expect.arrayContaining(["brief.md", "report.md"]));

    await expect(runner.dispatch(req(project, { task: PLAN, role: "plan" }))).resolves.toMatchObject({ window: expect.any(String) });
    expect((await readdir(dir)).includes("report.md")).toBe(false); // the new scout starts from a clean folder
  });

  it("sets nothing aside when firstmate refuses to tear the task down", async () => {
    const { runner, project, fake, home } = await setup();
    await runner.dispatch(req(project, { task: PLAN, role: "plan" }));
    await writeFile(path.join(fake.root, "bin", "fm-teardown.sh"), '#!/bin/bash\necho "REFUSED: the task still has work that has not landed" >&2\nexit 1\n');
    await expect(runner.retire(PLAN)).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("REFUSED") });
    expect((await stat(path.join(runner.fmHome, "data", PLAN))).isDirectory()).toBe(true);
    await expect(stat(home.resolve(".local", "replaced-tasks"))).rejects.toThrow();
  });

  it("copes with a task that has no folder, and rejects a task id that could reach outside the task folders", async () => {
    const { runner, fake, home } = await setup();
    await mkdir(runner.fmHome, { recursive: true });
    await expect(runner.retire(PLAN)).resolves.toBeUndefined();
    await expect(stat(home.resolve(".local", "replaced-tasks"))).rejects.toThrow();

    for (const bad of ["../x", "w-0a1b2c3d-plan/../../x", "", "UPPER", "-x"]) {
      await expect(runner.retire(bad), bad).rejects.toMatchObject({ code: "mission-failed" });
    }
    expect((await fake.calls(runner.fmHome)).filter((c) => c[0] === "fm-teardown.sh")).toHaveLength(0); // it has no record either, so there is nothing to tear down
  });

  it("does not ask firstmate to tear down a task whose record is gone, which it refuses, and still sets the task's folder aside so it can be started again", async () => {
    const { runner, project, fake, home } = await setup();
    await runner.dispatch(req(project, { task: PLAN, role: "plan" }));
    await rm(path.join(runner.fmHome, "state", `${PLAN}.meta`)); // torn down by an earlier try that was cut short
    await writeFile(path.join(fake.root, "bin", "fm-teardown.sh"), '#!/bin/bash\necho "error: teardown refused: task record is not a regular file" >&2\nexit 1\n');

    await expect(runner.retire(PLAN)).resolves.toBeUndefined();
    await expect(stat(path.join(runner.fmHome, "data", PLAN))).rejects.toThrow();
    expect(await readdir(home.resolve(".local", "replaced-tasks"))).toHaveLength(1);
    await expect(runner.dispatch(req(project, { task: PLAN, role: "plan" }))).resolves.toMatchObject({ window: expect.any(String) });
  });
});

describe("questions a first mate holds for a task", () => {
  const PLAN = "w-0a1b2c3d-plan";
  const BUILD = "w-0a1b2c3d-build";
  const PR = "https://github.com/a/b/pull/1";
  const names = async (fake: FakeFirstmate, fmHome: string) => (await fake.calls(fmHome)).map((c) => c[0] === "fm-captain-hold.sh" ? `${c[0]} ${c[1]}` : c[0]);
  const hold = (fmHome: string, exit: number) => writeFile(path.join(fmHome, "hold-open"), `${exit}\n`);

  it("lifts a hold, in the person's name, before it merges, and says the person approved the merge", async () => {
    const { runner, fake } = await setup();
    await mkdir(runner.fmHome, { recursive: true });
    await hold(runner.fmHome, 0);
    await runner.prMerge(BUILD, PR);
    expect(await names(fake, runner.fmHome)).toEqual(["fm-captain-hold.sh open", "fm-captain-hold.sh answers", "fm-pr-merge.sh"]);
    expect(await fake.answers(runner.fmHome)).toEqual([[BUILD, "The person approved the merge in the web app", "software-factory", "release"]]);
  });

  it("asks nothing of firstmate when no question is held, when there is no backlog, or when it cannot be told", async () => {
    for (const exit of [1, 3, 2, 99]) {
      const { runner, fake } = await setup();
      await mkdir(runner.fmHome, { recursive: true });
      await hold(runner.fmHome, exit);
      await runner.prMerge(BUILD, PR);
      expect(await names(fake, runner.fmHome), `exit ${exit}`).toEqual(["fm-captain-hold.sh open", "fm-pr-merge.sh"]);
      expect(await fake.answers(runner.fmHome)).toEqual([]);
    }
  });

  it("does not merge when the hold could not be lifted, and says why", async () => {
    const { runner, fake } = await setup();
    await mkdir(runner.fmHome, { recursive: true });
    await hold(runner.fmHome, 0);
    await writeFile(path.join(runner.fmHome, "answers-skip"), "");
    await expect(runner.prMerge(BUILD, PR)).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("fm-captain-hold.sh failed") });
    expect(await names(fake, runner.fmHome)).not.toContain("fm-pr-merge.sh");
  });

  it("closes a held question before it throws a task away, with a plain answer and no release", async () => {
    const { runner, project, fake } = await setup();
    await runner.dispatch(req(project, { task: PLAN, role: "plan" }));
    await hold(runner.fmHome, 0);
    await runner.retire(PLAN);
    expect((await names(fake, runner.fmHome)).slice(-3)).toEqual(["fm-captain-hold.sh open", "fm-captain-hold.sh answers", "fm-teardown.sh"]);
    expect(await fake.answers(runner.fmHome)).toEqual([[PLAN, "The person started this task over in the web app, so the question no longer applies", "software-factory"]]);
  });

  it("throws nothing away when the held question could not be closed", async () => {
    const { runner, project, fake } = await setup();
    await runner.dispatch(req(project, { task: PLAN, role: "plan" }));
    await hold(runner.fmHome, 0);
    await writeFile(path.join(runner.fmHome, "answers-skip"), "");
    await expect(runner.retire(PLAN)).rejects.toMatchObject({ code: "mission-failed" });
    expect((await fake.calls(runner.fmHome)).filter((c) => c[0] === "fm-teardown.sh")).toEqual([]);
    expect((await stat(path.join(runner.fmHome, "data", PLAN))).isDirectory()).toBe(true);
  });

  it("asks nothing when no question is held for a task that is thrown away", async () => {
    const { runner, project, fake } = await setup();
    await runner.dispatch(req(project, { task: PLAN, role: "plan" }));
    await runner.retire(PLAN);
    expect(await fake.answers(runner.fmHome)).toEqual([]);
    expect((await fake.calls(runner.fmHome)).filter((c) => c[0] === "fm-teardown.sh")).toEqual([["fm-teardown.sh", PLAN, "--force"]]);
  });
});

describe("the backlog", () => {
  it("is edited by hand in the home, so a backlog a first mate creates never makes firstmate refuse the web app's workers", async () => {
    const { runner, project } = await setup();
    await runner.dispatch(req(project));
    expect(await readFile(path.join(runner.fmHome, "config", "backlog-backend"), "utf8")).toBe("manual\n");
  });
});

describe("firstmate's keyed answers", () => {
  const scriptsWith = (results: Record<string, { code: number; stdout?: string; stderr?: string }>) => {
    const seen: { args: string[]; input?: string }[] = [];
    const exec: ExecFn = async (_file, args, opts) => {
      seen.push({ args, input: opts.input });
      const r = results[args[0] ?? ""] ?? { code: 0 };
      return { code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    };
    return { scripts: new FirstmateScripts("/fm", {}, exec), seen };
  };

  it("reads the exit code of the open question check: held is yes, not held and no backlog are no, anything else cannot be told", async () => {
    const answer = async (code: number) => scriptsWith({ open: { code } }).scripts.captainHeld("t1");
    expect(await answer(0)).toBe(true);
    expect(await answer(1)).toBe(false);
    expect(await answer(3)).toBe(false);
    expect(await answer(2)).toBeNull();
    expect(await answer(127)).toBeNull();
    expect(await answer(124)).toBeNull();
  });

  it("sends one answer line on standard input, with the task id first, tabs and line breaks in the words made into spaces, and a mode only for a release", async () => {
    const { scripts, seen } = scriptsWith({ answers: { code: 0, stdout: "closed: t1\nanswers: closed=1 skipped=0\n" } });
    await scripts.captainAnswer("t1", "line one\nline\ttwo\r\n", "done");
    await scripts.captainAnswer("t1", "approved", "release");
    expect(seen.map((s) => s.args)).toEqual([
      ["answers", "--any-origin", "--source", "software-factory"],
      ["answers", "--any-origin", "--source", "software-factory"],
    ]);
    expect(seen.map((s) => s.input)).toEqual(["t1\tline one line two\tsoftware-factory\n", "t1\tapproved\tsoftware-factory\trelease\n"]);
  });

  it("throws unless the question was closed, whatever the exit code says", async () => {
    const skipped = scriptsWith({ answers: { code: 1, stdout: "skipped: t1 (no captain-held task with that id)\nanswers: closed=0 skipped=1\n" } });
    await expect(skipped.scripts.captainAnswer("t1", "x", "done")).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("skipped: t1") });
    const quiet = scriptsWith({ answers: { code: 0, stdout: "answers: closed=0 skipped=0\n" } });
    await expect(quiet.scripts.captainAnswer("t1", "x", "done")).rejects.toMatchObject({ code: "mission-failed" });
    const contradiction = scriptsWith({ answers: { code: 1, stdout: "closed: t1\nanswers: closed=1 skipped=0\n" } });
    await expect(contradiction.scripts.captainAnswer("t1", "x", "done")).rejects.toMatchObject({ code: "mission-failed" });
    const refused = scriptsWith({ answers: { code: 1, stdout: "refused: t1 (release is attended only)\n" } });
    await expect(refused.scripts.captainAnswer("t1", "x", "release")).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("refused: t1") });
  });
});

describe("running a program with input", () => {
  const opts = { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000 };

  it("writes the input to its standard input and closes it", async () => {
    expect(await nodeExec("/bin/cat", [], { ...opts, input: "keyed answer\n" })).toEqual({ code: 0, stdout: "keyed answer\n", stderr: "" });
  });

  it("is not troubled by a program that never reads its input", async () => {
    const res = await nodeExec("/bin/echo", ["done"], { ...opts, input: "x".repeat(2_000_000) });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("done\n");
  });
});

describe("a machine that is slow to start programs", () => {
  const stopped = { code: 124, stdout: "", stderr: "\ntimed out", timedOut: true as const };
  const SNAPSHOT = JSON.stringify({ schema: "fm-fleet-snapshot.v1", generated: "t", tasks: [] });
  const scriptsWith = (answer: (file: string) => { code: number; stdout?: string; stderr?: string; timedOut?: true }) => {
    const seen: { file: string; timeoutMs: number }[] = [];
    const exec: ExecFn = async (file, _args, opts) => {
      seen.push({ file: path.basename(file), timeoutMs: opts.timeoutMs });
      const r = answer(path.basename(file));
      return { code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.timedOut ? { timedOut: r.timedOut } : {}) };
    };
    return { scripts: new FirstmateScripts("/fm", {}, exec), seen };
  };

  it("gives a spawn and the fleet snapshot the time they take where every program starts in a quarter of a second", async () => {
    const { scripts, seen } = scriptsWith((file) => (file === "fm-spawn.sh" ? { code: 0, stdout: "spawned t window=firstmate:fm-t worktree=/w\n" } : { code: 0, stdout: SNAPSHOT }));
    await scripts.spawn(["t"]);
    await scripts.snapshot();
    expect(seen).toEqual([
      { file: "fm-spawn.sh", timeoutMs: SPAWN_TIMEOUT_MS },
      { file: "fm-fleet-snapshot.sh", timeoutMs: SNAPSHOT_TIMEOUT_MS },
    ]);
    // Measured on such a machine: a spawn took over five minutes, and the snapshot 69 seconds when it was quiet and more than three minutes when it was not.
    expect(SPAWN_TIMEOUT_MS).toBeGreaterThanOrEqual(10 * 60_000);
    expect(SNAPSHOT_TIMEOUT_MS).toBeGreaterThanOrEqual(4 * 60_000);
  });

  it("says a spawn that ran out of time was stopped and can be started again, and does not try it again by itself", async () => {
    const { scripts, seen } = scriptsWith(() => stopped);
    const err = await scripts.spawn(["t"]).catch((e: Error) => e);
    expect(err).toMatchObject({ code: "mission-timeout", message: expect.stringContaining("took longer than 15 minutes") });
    expect((err as Error).message).toContain("starting it again is safe");
    expect(seen).toHaveLength(1);
  });

  it("does not take a spawn that exited with 124 on its own for one that ran out of time", async () => {
    const { scripts } = scriptsWith(() => ({ code: 124, stderr: "error: a step of its own timed out" }));
    await expect(scripts.spawn(["t"])).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("a step of its own timed out") });
  });

  it("says a snapshot that ran out of time was stopped, and keeps the plain failure for one that failed", async () => {
    await expect(scriptsWith(() => stopped).scripts.snapshot()).rejects.toMatchObject({ code: "mission-timeout", message: expect.stringContaining("took longer than 5 minutes") });
    await expect(scriptsWith(() => ({ code: 1, stderr: "boom" })).scripts.snapshot()).rejects.toMatchObject({ code: "mission-failed", message: "fm-fleet-snapshot.sh failed: boom" });
  });

  it("gives a teardown the time it takes there, says one that ran out of time may be only partly done, and keeps the plain failure for one that failed", async () => {
    const { scripts, seen } = scriptsWith(() => ({ code: 0 }));
    await scripts.teardown("t", true);
    expect(seen).toEqual([{ file: "fm-teardown.sh", timeoutMs: TEARDOWN_TIMEOUT_MS }]);
    expect(TEARDOWN_TIMEOUT_MS).toBeGreaterThanOrEqual(4 * 60_000); // it did not finish in one minute there
    await expect(scriptsWith(() => stopped).scripts.teardown("t")).rejects.toMatchObject({
      code: "mission-timeout",
      message: expect.stringContaining("only partly torn down"),
    });
    await expect(scriptsWith(() => ({ code: 1, stderr: "refused" })).scripts.teardown("t")).rejects.toMatchObject({ code: "mission-failed", message: "fm-teardown.sh failed: refused" });
  });

  it("does not start a second fleet snapshot while one is going, however many ask, and still answers each one from a run that began after it asked", async () => {
    const { base, home, fake } = await setup();
    let going = 0;
    let mostAtOnce = 0;
    let started = 0;
    const slow = new FirstmateRunner({
      home,
      root: fake.root,
      env: { PATH: testPath(fake.bin), HOME: base },
      tmuxDir: path.join(base, "tmux"),
      sleep: noSleep,
      exec: async (file, args, opts) => {
        if (path.basename(file) !== "fm-fleet-snapshot.sh") return nodeExec(file, args, opts);
        started++;
        mostAtOnce = Math.max(mostAtOnce, ++going);
        await new Promise((r) => setTimeout(r, 60));
        going--;
        return { code: 0, stdout: SNAPSHOT, stderr: "" };
      },
    });
    await mkdir(slow.fmHome, { recursive: true }); // before the first mission, firstmate's home is not there and the fleet is empty without asking
    const answers = await Promise.all(Array.from({ length: 8 }, () => slow.snapshot()));
    expect(answers.every((a) => a.tasks.length === 0)).toBe(true);
    expect(mostAtOnce).toBe(1);
    expect(started).toBe(2); // the one that was going, and one for all the others that came after it
  });

  it("clears what a spawn that ran out of time began, like any other spawn that failed", async () => {
    const { base, home, fake, project } = await setup();
    const slow = new FirstmateRunner({
      home,
      root: fake.root,
      env: { PATH: testPath(fake.bin), HOME: base },
      tmuxDir: path.join(base, "tmux"),
      sleep: noSleep,
      exec: (file, args, opts) => (path.basename(file) === "fm-spawn.sh" ? Promise.resolve(stopped) : nodeExec(file, args, opts)),
    });
    await expect(slow.dispatch(req(project))).rejects.toMatchObject({ code: "mission-timeout" });
    await expect(stat(path.join(slow.fmHome, "data", "w-0a1b2c3d-build"))).rejects.toThrow();
  });

  describe("telling a program that ran out of time from one that did not", () => {
    const opts = { env: { PATH: "/usr/bin:/bin" } };

    it("marks a program that was stopped for running too long", async () => {
      expect(await nodeExec("/bin/sleep", ["30"], { ...opts, timeoutMs: 200 })).toMatchObject({ code: 124, timedOut: true });
    });

    it("does not mark a program that exited with 124 itself, or one that never ran", async () => {
      const own = await nodeExec("/bin/sh", ["-c", "exit 124"], { ...opts, timeoutMs: 20_000 });
      expect(own).toEqual({ code: 124, stdout: "", stderr: "" });
      expect(await nodeExec("/no/such/program", [], { ...opts, timeoutMs: 20_000 })).toMatchObject({ code: 127 });
      expect(await nodeExec("/no/such/program", [], { ...opts, timeoutMs: 20_000 })).not.toHaveProperty("timedOut");
    });

    it("does not mark a program that was stopped for printing too much", async () => {
      const res = await nodeExec("/bin/sh", ["-c", "head -c 9000000 /dev/zero"], { ...opts, timeoutMs: 60_000 });
      expect(res.code).not.toBe(0);
      expect(res).not.toHaveProperty("timedOut");
    });

    it("reads the error the same way whatever the version of Node reports for a program that was stopped", () => {
      const err = (code: string | number | null, killed: boolean | undefined) => ({ code, killed, message: "failed" });
      expect(execFailure(err(null, true), "o", "e")).toEqual({ code: 124, stdout: "o", stderr: "e\ntimed out", timedOut: true });
      // Output past the buffer stops a program with `killed` set, and it is not a timeout.
      expect(execFailure(err("ERR_CHILD_PROCESS_STDIO_MAXBUFFER", true), "o", "e")).toEqual({ code: 124, stdout: "o", stderr: "e\ntimed out" });
      expect(execFailure(err("ENOENT", undefined), "", "")).toEqual({ code: 127, stdout: "", stderr: "\nfailed" });
      expect(execFailure(err(3, false), "o", "e")).toEqual({ code: 3, stdout: "o", stderr: "e" });
    });
  });
});

describe("steering and reading", () => {
  it("passes steering, control and teardown through with the right arguments and ignores teardown's instructions", async () => {
    const { runner, fake } = await setup();
    await mkdir(runner.fmHome, { recursive: true }); // the fake scripts log into it; a real home exists once a mission was dispatched
    await runner.steer("t1", "please add tests");
    await runner.steer("t1", "- starts with a dash", { resolveKey: "nm-RUN-review" });
    await runner.control("t1", "interrupt");
    await runner.teardown("t1");
    await runner.teardown("t1", { force: true });
    await runner.prCheck("t1", "https://github.com/a/b/pull/1");
    await runner.prMerge("t1", "https://github.com/a/b/pull/1");
    expect(await fake.calls(runner.fmHome)).toEqual([
      ["fm-send.sh", "t1", "please add tests"],
      ["fm-send.sh", "t1", "--resolve-key", "nm-RUN-review", " - starts with a dash"],
      ["fm-control.sh", "t1", "interrupt"],
      ["fm-teardown.sh", "t1"],
      ["fm-teardown.sh", "t1", "--force"],
      ["fm-pr-check.sh", "t1", "https://github.com/a/b/pull/1"],
      ["fm-captain-hold.sh", "open", "t1", "--distinguish-absent"], // the merge asks whether a first mate holds a question for the task, and finds none
      ["fm-pr-merge.sh", "t1", "https://github.com/a/b/pull/1"],
    ]);
  });

  it("presses only Down, Up and Enter in a worker's terminal, through firstmate's key path", async () => {
    const { runner, fake } = await setup();
    await mkdir(runner.fmHome, { recursive: true });
    await runner.pressKey("t1", "Down");
    await runner.pressKey("t1", "Up");
    await runner.pressKey("t1", "Enter");
    expect(await fake.calls(runner.fmHome)).toEqual([
      ["fm-send.sh", "t1", "--key", "Down"],
      ["fm-send.sh", "t1", "--key", "Up"],
      ["fm-send.sh", "t1", "--key", "Enter"],
    ]);

    // Anything else, such as a key that closes the worker or text that would be typed into it, never reaches the script.
    for (const key of ["C-c", "Escape", "y", "Enter Enter", "-l"]) {
      await expect(runner.pressKey("t1", key as never)).rejects.toMatchObject({ code: "mission-failed" });
    }
    expect((await fake.calls(runner.fmHome)).length).toBe(3);
  });

  it("says so when firstmate cannot press the key", async () => {
    const { runner, fake } = await setup();
    await mkdir(runner.fmHome, { recursive: true });
    await writeFile(path.join(fake.root, "bin", "fm-send.sh"), '#!/bin/bash\necho "error: key not sent to firstmate:fm-t1" >&2\nexit 1\n');
    await expect(runner.pressKey("t1", "Down")).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("key not sent") });
  });

  it("finds the Lavish page a task has open from firstmate's home and the home folder's Lavish records", async () => {
    const { runner, base } = await setup();
    const page = "/work/scratch/lav/plan.html";
    await mkdir(path.join(runner.fmHome, "state", "procevent"), { recursive: true });
    await writeFile(
      path.join(runner.fmHome, "state", "procevent", "lavish-0bd6e5b739cdc365.source"),
      ["adapter=lavish", "kind=task-owned", "owner_task=w-0a1b2c3d-plan", "argc=3", "argv:", "/fm/bin/fm-procevent-lavish.sh", "poll", page, ""].join("\n"),
    );
    expect(await runner.board("w-0a1b2c3d-plan")).toBeNull(); // Lavish has not opened it
    await mkdir(path.join(base, ".lavish-axi"), { recursive: true });
    await writeFile(
      path.join(base, ".lavish-axi", "state.json"),
      JSON.stringify({ sessions: { a: { file: page, url: "http://127.0.0.1:4387/session/0bd6e5b739cdc365", status: "open", updated_at: "2026-11-26T14:00:00.000Z" } } }),
    );
    expect(await runner.board("w-0a1b2c3d-plan")).toEqual({ url: "http://127.0.0.1:4387/session/0bd6e5b739cdc365", page: "plan.html" });
    expect(await runner.board("w-0a1b2c3d-build")).toBeNull();
  });

  it("peeks with colour codes removed and reads the snapshot", async () => {
    const { runner } = await setup();
    await mkdir(runner.fmHome, { recursive: true });
    expect(await runner.peek("t1", 20)).toBe("line one\nline two\n");
    const snap = await runner.snapshot();
    expect(snap.tasks.map((t) => t.id)).toEqual(["e3-stub"]);
  });

  it("reads a scout's report, capped, and only for valid task ids", async () => {
    const { runner } = await setup();
    const dir = path.join(runner.fmHome, "data", "w-0a1b2c3d-plan");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "report.md"), "# Plan\n".padEnd(300_000, "x"));
    expect((await runner.readReport("w-0a1b2c3d-plan"))?.length).toBe(200_000);
    expect(await runner.readReport("w-ffffffff-plan")).toBeNull();
    expect(await runner.readReport("../../etc/passwd")).toBeNull();
  });

  it("reports an empty fleet before anything was ever dispatched, without running a script", async () => {
    const { runner, fake } = await setup();
    const snap = await runner.snapshot();
    expect(snap).toMatchObject({ schema: "fm-fleet-snapshot.v1", tasks: [] });
    expect(await fake.calls(runner.fmHome)).toEqual([]);
  });

  it("reports a script that cannot run as a failure, not a crash", async () => {
    const base = await tempDir();
    const scripts = new FirstmateScripts(path.join(base, "no-such-firstmate"), { PATH: "/usr/bin:/bin" });
    await expect(scripts.send("t", "x")).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("fm-send.sh failed") });
  });
});

// Keep the type visible to editors that jump to it from the tests above.
export type { FakeFirstmate };

describe("gate preparation", () => {
  class RecordingGate implements GatePrep {
    calls: { project: string; dir: string; firstmateCallsSoFar: number }[] = [];
    failWith: Error | null = null;
    constructor(private readonly seen: () => Promise<number>) {}
    async ensure(project: Project, dir: string) {
      this.calls.push({ project: project.name, dir, firstmateCallsSoFar: await this.seen() });
      if (this.failWith) throw this.failWith;
    }
    async preflight(): Promise<PreflightCheck[]> {
      return [{ id: "gate-extra", ok: false, required: false, detail: "from the gate" }];
    }
  }

  async function withGate() {
    const ctx = await setup();
    const fmHome = firstmateHome(ctx.home);
    const gate = new RecordingGate(async () => (await ctx.fake.calls(fmHome)).length);
    const runner = new FirstmateRunner({
      home: ctx.home,
      root: ctx.fake.root,
      env: { PATH: testPath(ctx.fake.bin), HOME: ctx.base },
      tmuxDir: path.join(ctx.base, "tmux"),
      sleep: noSleep,
      gate,
    });
    return { ...ctx, runner, gate, fmHome };
  }

  it("gets the gate ready in the project's clone before a build starts, and before firstmate is called", async () => {
    const { runner, project, gate, home } = await withGate();
    await runner.dispatch(req(project));
    expect(gate.calls).toEqual([{ project: "acme-web", dir: projectCloneDir(home, "acme-web"), firstmateCallsSoFar: 0 }]);
  });

  it("does not prepare the gate for a scout, which never goes through it", async () => {
    const { runner, project, gate } = await withGate();
    await runner.dispatch(req(project, { role: "plan", task: "w-0a1b2c3d-plan" }));
    expect(gate.calls).toEqual([]);
  });

  it("starts nothing when the gate cannot be made ready, and keeps the clone for the next try", async () => {
    const { runner, project, gate, fake, fmHome, home } = await withGate();
    gate.failWith = new FactoryError("mission-failed", "acme-web cannot go through the no-mistakes gate yet");
    await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("cannot go through") });
    expect(await fake.calls(fmHome)).toEqual([]); // no brief, no spawn
    expect((await stat(path.join(projectCloneDir(home, "acme-web"), ".git"))).isDirectory()).toBe(true);

    gate.failWith = null;
    await expect(runner.dispatch(req(project))).resolves.toMatchObject({ window: expect.any(String) });
  });

  it("adds the gate's checks to the preflight list", async () => {
    const { runner } = await withGate();
    expect((await runner.preflight()).find((c) => c.id === "gate-extra")).toEqual({ id: "gate-extra", ok: false, required: false, detail: "from the gate" });
  });
});

describe("the Claude account in the preflight", () => {
  const SUBSCRIPTION = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });

  /** `firstRun` is what Claude Code's settings file says: false leaves the flag out, and a string is written as the file's own text. */
  async function withClaude(status: string, env: NodeJS.ProcessEnv = {}, harness = "claude", firstRun: boolean | string = true) {
    const ctx = await setup();
    await writeFile(path.join(ctx.base, ".claude.json"), typeof firstRun === "string" ? firstRun : JSON.stringify(firstRun ? { hasCompletedOnboarding: true } : { projects: {} }));
    await writeFile(path.join(ctx.fake.bin, "claude"), "#!/bin/sh\n");
    await chmod(path.join(ctx.fake.bin, "claude"), 0o755);
    await updateMissionsSettings(ctx.home, { harness, real_workers_confirmed: true });
    const asked: string[][] = [];
    const login = new ClaudeLoginReader({
      env: {},
      exec: async (_file, args) => {
        asked.push(args);
        return { code: 0, stdout: status, stderr: "" };
      },
    });
    const runner = new FirstmateRunner({
      home: ctx.home,
      root: ctx.fake.root,
      env: { PATH: testPath(ctx.fake.bin), HOME: ctx.base, ...env },
      tmuxDir: path.join(ctx.base, "tmux"),
      sleep: noSleep,
      login,
    });
    return { ...ctx, runner, asked };
  }
  const byId = (checks: { id: string }[], id: string) => checks.find((c) => c.id === id) as { ok: boolean; required: boolean; detail: string } | undefined;

  it("is happy with the claude.ai subscription and says which plan", async () => {
    const { runner } = await withClaude(SUBSCRIPTION);
    expect(byId(await runner.preflight(), "claude-login")).toEqual({ id: "claude-login", ok: true, required: false, detail: "Claude Code is signed in to the claude.ai subscription (max)" });
  });

  it("blocks starting a worker that would stop at a sign-in prompt", async () => {
    const { runner, project, fake } = await withClaude(JSON.stringify({ loggedIn: false }));
    expect(byId(await runner.preflight(), "claude-login")).toMatchObject({ ok: false, required: true, detail: expect.stringContaining("claude auth login") });
    await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "missions-unavailable", message: expect.stringContaining("not signed in") });
    expect(await fake.calls(runner.fmHome)).toEqual([]); // nothing was started
  });

  describe("the first-run setup of Claude Code", () => {
    it("is happy when Claude Code records that it has been through its first screens", async () => {
      const { runner } = await withClaude(SUBSCRIPTION);
      expect(byId(await runner.preflight(), "claude-first-run")).toEqual({ id: "claude-first-run", ok: true, required: true, detail: "Claude Code has finished its first-run setup" });
    });

    it("blocks starting a worker that would stop at the welcome screen, and starts nothing", async () => {
      const { runner, project, fake } = await withClaude(SUBSCRIPTION, {}, "claude", false);
      const check = byId(await runner.preflight(), "claude-first-run");
      expect(check).toMatchObject({ ok: false, required: true });
      expect(check?.detail).toContain("welcome screen");
      expect(check?.detail).toContain("Run `claude` once in a terminal");
      await expect(runner.dispatch(req(project))).rejects.toMatchObject({ code: "missions-unavailable", message: expect.stringContaining("first-run setup") });
      expect(await fake.calls(runner.fmHome)).toEqual([]);
    });

    it("counts anything but the flag being true as not set up: no file, no JSON, false, and the word true", async () => {
      for (const text of ["not json at all", "[]", "null", JSON.stringify({ hasCompletedOnboarding: false }), JSON.stringify({ hasCompletedOnboarding: "true" }), JSON.stringify({ hasCompletedOnboarding: 1 }), "{}"]) {
        const { runner } = await withClaude(SUBSCRIPTION, {}, "claude", text);
        expect(byId(await runner.preflight(), "claude-first-run"), text).toMatchObject({ ok: false, required: true });
      }
      const none = await withClaude(SUBSCRIPTION);
      await rm(path.join(none.base, ".claude.json"));
      expect(byId(await none.runner.preflight(), "claude-first-run")).toMatchObject({ ok: false, required: true });
    });

    it("looks in the folder CLAUDE_CONFIG_DIR names when it is set, and only there", async () => {
      const elsewhere = await withClaude(SUBSCRIPTION, {}, "claude", true);
      const dir = path.join(elsewhere.base, "claude-config");
      await mkdir(dir);
      // The home folder says yes, and the folder that is named says nothing, so it is not set up.
      const named = new FirstmateRunner({
        home: elsewhere.home,
        root: elsewhere.fake.root,
        env: { PATH: testPath(elsewhere.fake.bin), HOME: elsewhere.base, CLAUDE_CONFIG_DIR: dir },
        tmuxDir: path.join(elsewhere.base, "tmux"),
        sleep: noSleep,
        login: new ClaudeLoginReader({ env: {}, exec: async () => ({ code: 0, stdout: SUBSCRIPTION, stderr: "" }) }),
      });
      expect(byId(await named.preflight(), "claude-first-run")).toMatchObject({ ok: false });
      await writeFile(path.join(dir, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
      expect(byId(await named.preflight(), "claude-first-run")).toMatchObject({ ok: true });
    });

    it("can be switched off with FACTORY_SKIP_CLAUDE_FIRST_RUN=1 and by nothing else, and says so", async () => {
      const off = await withClaude(SUBSCRIPTION, { FACTORY_SKIP_CLAUDE_FIRST_RUN: "1" }, "claude", false);
      expect(byId(await off.runner.preflight(), "claude-first-run")).toMatchObject({ ok: true, required: true, detail: expect.stringContaining("switched off by FACTORY_SKIP_CLAUDE_FIRST_RUN=1") });
      for (const value of ["0", "true", "yes", ""]) {
        const still = await withClaude(SUBSCRIPTION, { FACTORY_SKIP_CLAUDE_FIRST_RUN: value }, "claude", false);
        expect(byId(await still.runner.preflight(), "claude-first-run"), value).toMatchObject({ ok: false });
      }
    });

    it("reads that flag and nothing else, so nothing else in the file can reach a screen", async () => {
      const text = JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { emailAddress: "private.person@example.invalid" }, projects: { "/secret/folder": {} }, userID: "abc123userid" });
      const { runner } = await withClaude(SUBSCRIPTION, {}, "claude", text);
      const shown = JSON.stringify(await runner.preflight());
      for (const secret of ["private.person", "/secret/folder", "abc123userid", "oauthAccount"]) expect(shown).not.toContain(secret);
    });

    it("is not asked about when a stand-in worker is used or Claude Code is missing", async () => {
      const standIn = await withClaude(SUBSCRIPTION, {}, "stub-worker.sh {id}", false);
      expect(byId(await standIn.runner.preflight(), "claude-first-run")).toBeUndefined();
    });
  });

  describe("the first mate", () => {
    async function firstMate(opts: { claude?: boolean; scripts?: string[] } = {}) {
      const ctx = await withClaude(SUBSCRIPTION);
      await updateMissionsSettings(ctx.home, { supervision: "first-mate" });
      if (opts.claude === false) await rm(path.join(ctx.fake.bin, "claude"));
      for (const name of opts.scripts ?? ["fm-inbox.sh", "fm-session-start.sh"]) {
        await writeFile(path.join(ctx.fake.root, "bin", name), "#!/bin/sh\n");
        await chmod(path.join(ctx.fake.root, "bin", name), 0o755);
      }
      return ctx;
    }

    it("is not listed in the preflight while the factory supervises, but can be asked for on its own, to decide whether it may be turned on", async () => {
      const { runner } = await withClaude(SUBSCRIPTION);
      const checks = await runner.preflight();
      expect(byId(checks, "first-mate-claude")).toBeUndefined();
      expect(byId(checks, "first-mate-scripts")).toBeUndefined();
      const own = await runner.firstMateChecks();
      expect(byId(own, "first-mate-claude")).toMatchObject({ ok: true, required: true });
      expect(byId(own, "first-mate-scripts")).toMatchObject({ ok: false, required: true, detail: expect.stringContaining("fm-inbox.sh") });
    });

    it("needs Claude Code and firstmate's inbox and session-start scripts, and says so when they are there", async () => {
      const { runner } = await firstMate();
      const checks = await runner.preflight();
      expect(byId(checks, "first-mate-claude")).toMatchObject({ ok: true, required: true });
      expect(byId(checks, "first-mate-scripts")).toMatchObject({ ok: true, required: true, detail: "firstmate has the scripts a first mate needs" });
    });

    it("blocks, naming what is missing, when a script is not there or Claude Code is not installed", async () => {
      const noScripts = await firstMate({ scripts: ["fm-session-start.sh"] });
      expect(byId(await noScripts.runner.preflight(), "first-mate-scripts")).toMatchObject({ ok: false, required: true, detail: expect.stringContaining("fm-inbox.sh") });
      const none = await firstMate({ scripts: [] });
      expect(byId(await none.runner.preflight(), "first-mate-scripts")?.detail).toContain("fm-inbox.sh, fm-session-start.sh");
      const noClaude = await firstMate({ claude: false });
      expect(byId(await noClaude.runner.preflight(), "first-mate-claude")).toMatchObject({ ok: false, required: true, detail: expect.stringContaining("Install the claude CLI") });
    });

    it("also asks whether Claude Code is signed in when the workers use another program, because the first mate always runs on it", async () => {
      const ctx = await firstMate();
      await updateMissionsSettings(ctx.home, { harness: "stub-worker.sh {id}" });
      expect(byId(await ctx.runner.preflight(), "claude-login")).toMatchObject({ ok: true });
      // With claude as the worker the login is already asked about, and only once.
      const same = await firstMate();
      expect((await same.runner.preflight()).filter((c) => c.id === "claude-login")).toHaveLength(1);
    });
  });

  it("only warns when it is signed in some other way, because that still works", async () => {
    const { runner } = await withClaude(JSON.stringify({ loggedIn: true, authMethod: "apiKey", apiProvider: "firstParty" }));
    expect(byId(await runner.preflight(), "claude-login")).toMatchObject({ ok: false, required: false, detail: expect.stringContaining("apiKey") });
  });

  it("says that an API key in its environment is removed from workers, by name and never by value", async () => {
    const { runner } = await withClaude(SUBSCRIPTION, { ANTHROPIC_API_KEY: "sk-ant-api03-shouldnotshow" });
    const check = byId(await runner.preflight(), "claude-api-env");
    expect(check).toMatchObject({ ok: true, required: false, detail: expect.stringContaining("ANTHROPIC_API_KEY is set in the factory's environment. The factory removes it") });
    expect(JSON.stringify(check)).not.toContain("shouldnotshow");

    const kept = await withClaude(SUBSCRIPTION, { ANTHROPIC_API_KEY: "sk-ant-x", FACTORY_KEEP_API_ENV: "1" });
    expect(byId(await kept.runner.preflight(), "claude-api-env")).toMatchObject({ ok: false, detail: expect.stringContaining("may bill an API account") });
  });

  it("says nothing about the account when there is no API key, when Claude Code is missing, or when a stand-in worker is used", async () => {
    const quiet = await withClaude(SUBSCRIPTION);
    expect(byId(await quiet.runner.preflight(), "claude-api-env")).toBeUndefined();

    const standIn = await withClaude(SUBSCRIPTION, {}, "stub-worker.sh {id}");
    expect(byId(await standIn.runner.preflight(), "claude-login")).toBeUndefined();
    expect(standIn.asked).toEqual([]);

    const ctx = await setup();
    await updateMissionsSettings(ctx.home, { harness: "claude" });
    const asked: string[][] = [];
    const runner = new FirstmateRunner({
      home: ctx.home,
      root: ctx.fake.root,
      env: { PATH: testPath(ctx.fake.bin), HOME: ctx.base },
      tmuxDir: path.join(ctx.base, "tmux"),
      sleep: noSleep,
      login: new ClaudeLoginReader({ env: {}, exec: async (_f, args) => (asked.push(args), { code: 0, stdout: SUBSCRIPTION, stderr: "" }) }),
    });
    const checks = await runner.preflight();
    expect(byId(checks, "claude")).toMatchObject({ ok: false }); // not on the PATH
    expect(byId(checks, "claude-login")).toBeUndefined();
    expect(asked).toEqual([]);
  });
});
