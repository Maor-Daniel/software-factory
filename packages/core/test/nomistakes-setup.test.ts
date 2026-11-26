import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { FactoryHome, GateDaemon, GateSetup, NoMistakesClient, type Project, ProjectGateSetup, projectCloneDir, setLocalPath } from "../src";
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
  return { base, home, fake, client, daemon, gate, project, clone, skillsDir, gitEnv, origin };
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

describe("GateSetup.prepare", () => {
  it("starts the daemon and registers the clone, says what it did, and does nothing the second time", async () => {
    const { gate, project, clone, fake } = await setup();
    const first = await gate.prepare(project, clone);
    expect(first.installed).toBe(true);
    expect(first.did).toEqual(["Started the factory's own no-mistakes daemon", "Registered the clone with no-mistakes"]);
    expect(first.readiness.checks.find((c) => c.id === "gate-installed")?.status).toBe("pass");
    const order = await calls(fake);
    expect(order.indexOf("init --skip-user-skill")).toBeGreaterThan(order.indexOf("daemon run"));

    const again = await gate.prepare(project, clone);
    expect(again).toMatchObject({ installed: true, did: [] });
    const after = await calls(fake);
    expect(after.filter((c) => c === "daemon run")).toHaveLength(1);
    expect(after.filter((c) => c.startsWith("init"))).toHaveLength(1);
  });

  it("only registers the clone when the daemon is already running, and only starts the daemon when the clone is registered", async () => {
    const a = await setup();
    await a.daemon.ensure();
    expect((await a.gate.prepare(a.project, a.clone)).did).toEqual(["Registered the clone with no-mistakes"]);

    const b = await setup();
    await sh("git", ["-C", b.clone, "remote", "add", "no-mistakes", path.join(b.base, "gate.git")]);
    expect((await b.gate.prepare(b.project, b.clone)).did).toEqual(["Started the factory's own no-mistakes daemon"]);
    expect((await calls(b.fake)).filter((c) => c.startsWith("init"))).toEqual([]);
  });

  it("hands back a check that fails as an answer, and starts nothing while one does", async () => {
    const { gate, project, clone, fake } = await setup({ identity: false });
    const res = await gate.prepare(project, clone);
    expect(res.installed).toBe(false);
    expect(res.did).toEqual([]);
    expect(res.readiness.ready).toBe(false);
    expect(res.readiness.checks.find((c) => c.id === "committer-identity")).toMatchObject({ status: "fail", detail: expect.stringContaining("`git config --global user.name") });
    expect(await fake.calls()).toEqual([]);
  });

  it("reports a failed init as an error, with the daemon left up for the next try", async () => {
    const { gate, project, clone, fake, daemon } = await setup();
    await fake.put("init-fails", "");
    await expect(gate.prepare(project, clone)).rejects.toMatchObject({ code: "gate-failed", message: expect.stringContaining("init failed") });
    expect(await daemon.running()).toBe(true);
  });

  it("does not say a clone is registered, or call the gate installed, when init succeeded but registered nothing", async () => {
    const { gate, project, clone, fake } = await setup();
    await fake.put("init-registers-nothing", "");
    const res = await gate.prepare(project, clone);
    expect(res.installed).toBe(false);
    expect(res.did).toEqual(["Started the factory's own no-mistakes daemon"]);
    expect(res.readiness.checks.find((c) => c.id === "gate-installed")?.status).toBe("warn");
  });
});

describe("ProjectGateSetup", () => {
  /** A project with a checkout of the person's own, and a stand-in for the runner that makes the factory's clone the way the real one does. */
  async function projectSetup(opts: { identity?: boolean; mode?: Project["delivery_mode"]; checkoutIdentity?: boolean } = {}) {
    const s = await setup(opts);
    const checkout = path.join(s.base, "my-checkout");
    await sh("git", ["clone", "-q", s.origin, checkout]);
    if (opts.checkoutIdentity) {
      await sh("git", ["-C", checkout, "config", "user.name", "Local Name"]);
      await sh("git", ["-C", checkout, "config", "user.email", "local@example.invalid"]);
    }
    await setLocalPath(s.home, s.project.name, checkout);
    const cloneDir = projectCloneDir(s.home, s.project.name);
    const made = { count: 0 };
    const clones = {
      async prepareClone(project: Project) {
        made.count++;
        if (!(await stat(path.join(cloneDir, ".git")).then(() => true, () => false))) {
          await mkdir(path.dirname(cloneDir), { recursive: true });
          await sh("git", ["clone", "-q", "--no-hardlinks", "--", checkout, cloneDir]);
          await sh("git", ["-C", cloneDir, "remote", "set-url", "origin", project.remote]);
        }
        return cloneDir;
      },
    };
    const setUp = new ProjectGateSetup({ home: s.home, clones, setup: s.gate, client: s.client, gitEnv: s.gitEnv });
    return { ...s, checkout, cloneDir, made, setUp, clones };
  }

  const localConfig = async (dir: string) => (await sh("git", ["-C", dir, "config", "--local", "--list"], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } })).stdout;

  it("makes the clone, starts the daemon and registers the clone, and says each thing it did", async () => {
    const { setUp, project, cloneDir, fake } = await projectSetup();
    const res = await setUp.setUp(project);
    expect(res.installed).toBe(true);
    expect(res.clone).toBe(cloneDir);
    expect(res.did).toEqual([
      "Cloned your checkout into the factory's own folder",
      "Started the factory's own no-mistakes daemon",
      "Registered the clone with no-mistakes",
    ]);
    expect(res.readiness.ready).toBe(true);
    expect((await sh("git", ["-C", cloneDir, "remote"])).stdout.split("\n")).toContain("no-mistakes");
    // init ran in the factory's clone and nowhere else.
    expect((await fake.calls()).filter((c) => c[1] === "init").map((c) => c[0])).toEqual([await realpath(cloneDir)]);
  });

  it("never changes the person's checkout, not its remotes, its settings or its files", async () => {
    const { setUp, project, checkout } = await projectSetup({ identity: false, checkoutIdentity: true });
    const before = { remotes: (await sh("git", ["-C", checkout, "remote", "-v"])).stdout, config: await localConfig(checkout), status: (await sh("git", ["-C", checkout, "status", "--porcelain"])).stdout, head: (await sh("git", ["-C", checkout, "rev-parse", "HEAD"])).stdout };
    await setUp.setUp(project);
    expect({ remotes: (await sh("git", ["-C", checkout, "remote", "-v"])).stdout, config: await localConfig(checkout), status: (await sh("git", ["-C", checkout, "status", "--porcelain"])).stdout, head: (await sh("git", ["-C", checkout, "rev-parse", "HEAD"])).stdout }).toEqual(before);
    expect((await sh("git", ["-C", checkout, "remote"])).stdout.split("\n")).not.toContain("no-mistakes");
  });

  it("copies the git name and email from the checkout into the clone when only the checkout has them", async () => {
    const { setUp, project, cloneDir } = await projectSetup({ identity: false, checkoutIdentity: true });
    const res = await setUp.setUp(project);
    expect(res.installed).toBe(true);
    expect(res.did).toContain("Copied the git name and email from your checkout into the clone");
    expect((await sh("git", ["-C", cloneDir, "config", "--local", "user.name"])).stdout.trim()).toBe("Local Name");
    expect((await sh("git", ["-C", cloneDir, "config", "--local", "user.email"])).stdout.trim()).toBe("local@example.invalid");
  });

  it("copies both the name and the email when the clone has only one of them", async () => {
    const { setUp, project, cloneDir, clones } = await projectSetup({ identity: false, checkoutIdentity: true });
    await clones.prepareClone(project);
    await sh("git", ["-C", cloneDir, "config", "user.name", "Only A Name"]);
    const res = await setUp.setUp(project);
    expect(res.installed).toBe(true);
    expect(res.did).toContain("Copied the git name and email from your checkout into the clone");
    expect((await sh("git", ["-C", cloneDir, "config", "--local", "user.name"])).stdout.trim()).toBe("Local Name");
    expect((await sh("git", ["-C", cloneDir, "config", "--local", "user.email"])).stdout.trim()).toBe("local@example.invalid");
  });

  it("copies nothing when the checkout has only half an identity, rather than writing an empty one", async () => {
    const { setUp, project, cloneDir, checkout } = await projectSetup({ identity: false });
    await sh("git", ["-C", checkout, "config", "user.name", "Name Without Email"]);
    const res = await setUp.setUp(project);
    expect(res.installed).toBe(false);
    expect(res.did).toEqual(["Cloned your checkout into the factory's own folder"]);
    await expect(sh("git", ["-C", cloneDir, "config", "--local", "user.name"])).rejects.toBeDefined();
    await expect(sh("git", ["-C", cloneDir, "config", "--local", "user.email"])).rejects.toBeDefined();
  });

  it("does not copy an identity when git already has one for the clone, and does not touch the global settings", async () => {
    const { setUp, project, cloneDir, gitEnv } = await projectSetup({ checkoutIdentity: true });
    const globalBefore = await readFile(gitEnv.GIT_CONFIG_GLOBAL as string, "utf8");
    const res = await setUp.setUp(project);
    expect(res.did.join("|")).not.toContain("Copied");
    await expect(sh("git", ["-C", cloneDir, "config", "--local", "user.name"])).rejects.toBeDefined();
    expect(await readFile(gitEnv.GIT_CONFIG_GLOBAL as string, "utf8")).toBe(globalBefore);
  });

  it("does not invent an identity when neither the clone nor the checkout has one, and says it still fails", async () => {
    const { setUp, project, cloneDir, fake } = await projectSetup({ identity: false });
    const res = await setUp.setUp(project);
    expect(res.installed).toBe(false);
    expect(res.did).toEqual(["Cloned your checkout into the factory's own folder"]);
    expect(res.readiness.checks.find((c) => c.id === "committer-identity")?.status).toBe("fail");
    await expect(sh("git", ["-C", cloneDir, "config", "--local", "user.name"])).rejects.toBeDefined();
    // Nothing was started for a gate that could not work. The only call is the one that asks the tool for its version.
    expect(await calls(fake)).toEqual(["--version"]);
  });

  it("does nothing the second time, and starts one daemon and one init for two clicks at once", async () => {
    const { setUp, project, fake, made } = await projectSetup();
    const [a, b] = await Promise.all([setUp.setUp(project), setUp.setUp(project)]);
    expect(a.installed && b.installed).toBe(true);
    const order = await calls(fake);
    expect(order.filter((c) => c === "daemon run")).toHaveLength(1);
    expect(order.filter((c) => c.startsWith("init"))).toHaveLength(1);
    expect(made.count).toBe(2);
    const third = await setUp.setUp(project);
    expect(third.did).toEqual([]);
  });

  it("refuses a project that does not use the gate, a project with no checkout here and a machine without no-mistakes, each in words", async () => {
    const direct = await projectSetup({ mode: "direct-pr" });
    await expect(direct.setUp.setUp(direct.project)).rejects.toMatchObject({ code: "project-invalid", message: expect.stringContaining("direct-pr delivery mode") });
    expect(direct.made.count).toBe(0);

    const none = await setup();
    const alone = new ProjectGateSetup({ home: none.home, clones: { prepareClone: async () => none.clone }, setup: none.gate, client: none.client, gitEnv: none.gitEnv });
    await expect(alone.setUp(none.project)).rejects.toMatchObject({ code: "project-invalid", message: expect.stringContaining("no checkout on this machine") });

    const ready = await projectSetup();
    const missingTool = new ProjectGateSetup({
      home: ready.home,
      clones: { prepareClone: async () => ready.cloneDir },
      setup: ready.gate,
      client: new NoMistakesClient({ home: ready.home, env: { PATH: path.join(ready.base, "empty-bin") } }),
      gitEnv: ready.gitEnv,
    });
    await expect(missingTool.setUp(ready.project)).rejects.toMatchObject({ code: "gate-unavailable", message: expect.stringContaining("`go install github.com/kunchenguid/no-mistakes/cmd/no-mistakes@latest`") });
    expect(await ready.fake.calls()).toEqual([]);
  });

  it("reports a failed init as an error and leaves the clone it made, so the next try goes on from there", async () => {
    const { setUp, project, fake, cloneDir } = await projectSetup();
    await fake.put("init-fails", "");
    await expect(setUp.setUp(project)).rejects.toMatchObject({ code: "gate-failed", message: expect.stringContaining("init failed") });
    expect((await stat(path.join(cloneDir, ".git"))).isDirectory()).toBe(true);
  });
});
