import { execFile } from "node:child_process";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { FactoryHome, GateDaemon, GateSetup, NoMistakesClient, type Project } from "../src";
import { testPath } from "./fake-firstmate";
import { type FakeNoMistakes, fakeNoMistakes } from "./fake-nomistakes";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const sh = promisify(execFile);
const started: FakeNoMistakes[] = [];
// Any daemon the code under test started must be ended, or the stand-in keeps looping after the test.
afterEach(async () => {
  await Promise.all(started.splice(0).map((f) => f.daemonDown()));
});

async function setup(opts: { identity?: boolean; mode?: Project["delivery_mode"] } = {}) {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  const fake = await fakeNoMistakes(home, base);
  started.push(fake);
  const client = new NoMistakesClient({ home, env: { PATH: testPath(fake.bin) } });
  const daemon = new GateDaemon({ home, client, startTimeoutMs: 1500 });

  // A local origin that already has main, and a clone of it standing in for the factory's own project clone.
  const origin = path.join(base, "origin.git");
  const seed = path.join(base, "seed");
  await sh("git", ["init", "-q", "--bare", "-b", "main", origin]);
  await sh("git", ["init", "-q", "-b", "main", seed]);
  await writeFile(path.join(seed, "a.txt"), "a\n");
  await sh("git", ["-C", seed, "add", "."]);
  await sh("git", ["-C", seed, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init"]);
  await sh("git", ["-C", seed, "push", "-q", origin, "main"]);
  const clone = path.join(base, "clone");
  await sh("git", ["clone", "-q", origin, clone]);

  // Git's settings are read from a file the test controls, so the result does not depend on the machine running it.
  const gitconfig = path.join(base, "gitconfig");
  await writeFile(gitconfig, opts.identity === false ? "" : "[user]\n\tname = Test\n\temail = test@example.invalid\n");
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" };

  const skillsDir = path.join(base, "claude", "skills");
  const gate = new GateSetup({ home, client, daemon, skillsDir, gitEnv });
  const project: Project = { name: "acme-web", remote: origin, default_branch: "main", delivery_mode: opts.mode ?? "no-mistakes", skills: [] };
  return { base, home, fake, client, daemon, gate, project, clone, skillsDir };
}

const calls = async (fake: FakeNoMistakes) => (await fake.calls()).map((c) => c.slice(1).join(" "));

describe("GateDaemon", () => {
  it("starts the daemon with the factory's home and waits until it is healthy", async () => {
    const { daemon, fake } = await setup();
    await daemon.ensure();
    expect(await daemon.running()).toBe(true);
    expect((await calls(fake)).filter((c) => c === "daemon run")).toHaveLength(1);
    // The daemon logs somewhere inside the factory home, which is not exported.
    expect((await stat(daemon.logFile)).isFile()).toBe(true);
    expect(daemon.logFile).toContain(`${path.sep}.local${path.sep}logs${path.sep}`);
  });

  it("leaves a running daemon alone, and starts one daemon for two builds that ask at once", async () => {
    const { daemon, fake } = await setup();
    await Promise.all([daemon.ensure(), daemon.ensure(), daemon.ensure()]);
    await daemon.ensure();
    expect((await calls(fake)).filter((c) => c === "daemon run")).toHaveLength(1);
  });

  it("says why when the daemon exits right away, quoting what it logged", async () => {
    const { daemon, fake } = await setup();
    await fake.put("daemon-refuses", "");
    await expect(daemon.ensure()).rejects.toMatchObject({ code: "gate-unavailable", message: expect.stringMatching(/exited right after it started.*cannot start/) });
  });

  it("gives up when the daemon never becomes healthy", async () => {
    const { fake, home, client } = await setup();
    await fake.put("daemon-hangs", "");
    const slow = new GateDaemon({ home, client, startTimeoutMs: 500 });
    await expect(slow.ensure()).rejects.toMatchObject({ code: "gate-unavailable", message: expect.stringContaining("did not come up") });
  });

  it("says the tool is missing when it cannot be started", async () => {
    const { home } = await setup();
    const bare = new GateDaemon({ home, client: new NoMistakesClient({ home, env: { PATH: "/usr/bin:/bin" } }), startTimeoutMs: 1000 });
    await expect(bare.ensure()).rejects.toMatchObject({ code: "gate-unavailable", message: expect.stringContaining("not installed") });
  });

  it("refuses to start when the socket path would be too long", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "x".repeat(100)));
    const fake = await fakeNoMistakes(home, base);
    started.push(fake);
    const client = new NoMistakesClient({ home, env: { PATH: testPath(fake.bin) } });
    await expect(new GateDaemon({ home, client }).ensure()).rejects.toMatchObject({ code: "gate-unavailable", message: expect.stringContaining("fewer than 103") });
  });

  it("stops the daemon through the tool", async () => {
    const { daemon, fake } = await setup();
    await daemon.ensure();
    expect(await daemon.stop()).toMatchObject({ stopped: true });
    expect(await daemon.running()).toBe(false);
    expect(await calls(fake)).toContain("daemon stop");
  });
});

describe("GateSetup.ensure", () => {
  it("starts the daemon, then registers the clone with the gate, and does neither twice", async () => {
    const { gate, project, clone, fake } = await setup();
    await gate.ensure(project, clone);

    const log = await fake.calls();
    const order = log.map((c) => c.slice(1).join(" "));
    // The daemon is up before init runs, because init would start one itself (a launchd agent on macOS).
    expect(order.indexOf("daemon run")).toBeGreaterThan(-1);
    expect(order.indexOf("init --skip-user-skill")).toBeGreaterThan(order.indexOf("daemon run"));
    // init ran inside the factory's clone, never anywhere else, with the tool's own skill install switched off.
    expect(log.filter((c) => c[1] === "init").map((c) => c[0])).toEqual([await realpath(clone)]);
    expect((await sh("git", ["-C", clone, "remote"])).stdout.split("\n")).toContain("no-mistakes");

    await gate.ensure(project, clone);
    const again = await calls(fake);
    expect(again.filter((c) => c === "daemon run")).toHaveLength(1);
    expect(again.filter((c) => c.startsWith("init"))).toHaveLength(1);
  });

  it("does nothing for a project that does not use the gate", async () => {
    const { gate, project, clone, fake } = await setup({ mode: "direct-pr" });
    await gate.ensure(project, clone);
    expect(await fake.calls()).toEqual([]);
  });

  it("refuses before starting anything when git has no committer identity", async () => {
    const { gate, project, clone, fake } = await setup({ identity: false });
    await expect(gate.ensure(project, clone)).rejects.toMatchObject({
      code: "mission-failed",
      message: expect.stringContaining("committer name and email"),
    });
    expect(await fake.calls()).toEqual([]); // no daemon, no init
  });

  it("refuses when origin has no default branch, saying so", async () => {
    const { gate, project, clone, fake, base } = await setup();
    const empty = path.join(base, "empty.git");
    await sh("git", ["init", "-q", "--bare", "-b", "main", empty]);
    await sh("git", ["-C", clone, "remote", "set-url", "origin", empty]);
    await expect(gate.ensure(project, clone)).rejects.toMatchObject({ code: "mission-failed", message: expect.stringContaining("no main branch yet") });
    expect(await fake.calls()).toEqual([]);
  });

  it("reports a failed init, and the daemon stays up for the next try", async () => {
    const { gate, project, clone, fake, daemon } = await setup();
    await fake.put("init-fails", "");
    await expect(gate.ensure(project, clone)).rejects.toMatchObject({ code: "gate-failed", message: expect.stringContaining("init failed") });
    expect(await daemon.running()).toBe(true);
  });
});

describe("GateSetup.preflight", () => {
  it("says what is missing without blocking anything", async () => {
    const { home } = await setup();
    // A tool that is not installed is one line, and nothing else is worth checking.
    const missing = new GateSetup({
      home,
      client: new NoMistakesClient({ home, env: { PATH: "/usr/bin:/bin" } }),
      daemon: new GateDaemon({ home, client: new NoMistakesClient({ home, env: { PATH: "/usr/bin:/bin" } }) }),
      skillsDir: "/nowhere",
    });
    const checks = await missing.preflight();
    expect(checks).toEqual([expect.objectContaining({ id: "no-mistakes", ok: false, required: false, detail: expect.stringContaining("go install") })]);
  });

  it("reports the daemon and the worker skill when the tool is installed", async () => {
    const { gate, fake, skillsDir } = await setup();
    let checks = await gate.preflight();
    expect(checks.every((c) => !c.required)).toBe(true);
    expect(Object.fromEntries(checks.map((c) => [c.id, c.ok]))).toEqual({ "no-mistakes": true, "gate-daemon": false, "no-mistakes-skill": false });
    expect(checks.find((c) => c.id === "no-mistakes-skill")?.detail).toContain(skillsDir);

    await fake.daemonUp();
    await mkdir(path.join(skillsDir, "no-mistakes"), { recursive: true });
    await writeFile(path.join(skillsDir, "no-mistakes", "SKILL.md"), "---\nname: no-mistakes\n---\n");
    checks = await gate.preflight();
    expect(Object.fromEntries(checks.map((c) => [c.id, c.ok]))).toEqual({ "no-mistakes": true, "gate-daemon": true, "no-mistakes-skill": true });
  });
});
