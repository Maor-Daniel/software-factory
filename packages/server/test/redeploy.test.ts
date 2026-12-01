import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Run, type RunResult, runCommand } from "@factory/core";
import { FactoryHome } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";
import { RELAUNCH_SCRIPT, type RedeployJob, Redeployer, RedeployRefused, type RelaunchSpec } from "../src";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const bad = (stderr: string): RunResult => ({ code: 1, stdout: "", stderr });

interface Fake {
  calls: string[];
  run: Run;
}

/** A Run that answers git questions from a table and records everything it was asked, so a test can read the order of the steps. */
function fake(over: { [cmd: string]: RunResult | undefined } = {}, state: { head: string[]; dirty?: boolean; counts?: string; branch?: string; upstream?: string } = { head: ["aaa", "aaa"] }): Fake {
  const calls: string[] = [];
  let merged = false;
  const run: Run = async (bin, args) => {
    const key = [bin, ...args].join(" ");
    calls.push(key);
    const hit = Object.entries(over).find(([k]) => key.startsWith(k));
    if (hit?.[1]) return hit[1];
    if (key.startsWith("git merge")) merged = true;
    if (key === "git rev-parse HEAD") return ok(`${merged ? state.head[state.head.length - 1] : state.head[0]}\n`);
    if (key.startsWith("git symbolic-ref")) return state.branch === "" ? bad("") : ok(`${state.branch ?? "main"}\n`);
    if (key.startsWith("git rev-parse --abbrev-ref")) return state.upstream === "" ? bad("no upstream") : ok(`${state.upstream ?? "origin/main"}\n`);
    if (key.startsWith("git status")) return ok(state.dirty ? " M file\n" : "");
    if (key.startsWith("git rev-list")) return ok(`${state.counts ?? "0\t0"}\n`);
    return ok();
  };
  return { calls, run };
}

function make(f: Fake, extra: Partial<ConstructorParameters<typeof Redeployer>[0]> = {}) {
  const relaunched: RelaunchSpec[] = [];
  const stopped: number[] = [];
  const events: RedeployJob[] = [];
  const r = new Redeployer({
    root: "/repo",
    run: f.run,
    supportCheck: () => true,
    depsStale: () => false,
    publish: (j) => events.push(j),
    relaunch: (s) => void relaunched.push(s),
    spec: () => ({ command: "node", args: ["main.js", "serve"], cwd: "/repo", env: {}, pid: 42, port: 4400, logDir: "/logs" }),
    stop: () => void stopped.push(1),
    now: () => new Date("2026-01-02T03:04:05Z"),
    ...extra,
  });
  return { r, relaunched, stopped, events };
}

async function finish(r: Redeployer) {
  for (let i = 0; i < 200; i++) {
    const j = (await r.status()).job;
    if (j && j.state !== "running") return j;
    await new Promise((x) => setTimeout(x, 5));
  }
  throw new Error("job did not finish");
}

describe("Redeployer", () => {
  it("runs the steps in order and restarts, skipping npm ci when node_modules is current", async () => {
    const f = fake({}, { head: ["aaa", "bbb"] });
    const { r, relaunched } = make(f);
    await r.start({ pull: true });
    const job = await finish(r);
    expect(job.state).toBe("restarting");
    expect(job.steps.map((s) => `${s.id}:${s.state}`)).toEqual(["check:done", "pull:done", "install:skipped", "build:done", "restart:running"]);
    const mutating = f.calls.filter((c) => /^(git (fetch|merge)|npm)/.test(c));
    expect(mutating).toEqual(["git fetch --quiet", "git merge --ff-only @{u}", "npm run build"]);
    expect(relaunched).toHaveLength(1);
    expect(relaunched[0]).toMatchObject({ pid: 42, port: 4400, command: "node" });
    expect(relaunched[0]?.logFile).toBe("/logs/serve-2026-01-02-03-04-05.log");
  });

  it("runs npm ci first when node_modules is behind the lockfile, even with nothing to pull", async () => {
    const f = fake({}, { head: ["aaa"] });
    const { r } = make(f, { depsStale: () => true });
    await r.start({ pull: false });
    await finish(r);
    expect(f.calls.filter((c) => c.startsWith("npm"))).toEqual(["npm ci --no-audit --no-fund", "npm run build"]);
  });

  it("keeps asking for npm ci on the next run after a failed install", async () => {
    let installed = false;
    const f = fake({ "npm ci": bad("network down") });
    const { r } = make(f, { depsStale: () => !installed });
    await r.start({ pull: false });
    expect((await finish(r)).steps.find((s) => s.id === "install")?.state).toBe("failed");
    const g = fake();
    const second = make(g, { depsStale: () => !installed });
    await second.r.start({ pull: false });
    await finish(second.r);
    expect(g.calls).toContain("npm ci --no-audit --no-fund");
  });

  it("with pull off, only builds and restarts, and touches no remote", async () => {
    const f = fake({}, { head: ["aaa"], dirty: true });
    const { r } = make(f);
    await r.start({ pull: false });
    const job = await finish(r);
    expect(job.steps.find((s) => s.id === "pull")?.state).toBe("skipped");
    expect(f.calls.some((c) => c.startsWith("git fetch") || c.startsWith("git merge"))).toBe(false);
  });

  it("stops at a failed build, shows its output, and never restarts", async () => {
    const f = fake({ "npm run build": bad("vite exploded\nline 2") });
    const { r, relaunched, stopped } = make(f);
    await r.start({ pull: false });
    const job = await finish(r);
    expect(job.state).toBe("failed");
    expect(job.steps.find((s) => s.id === "build")).toMatchObject({ state: "failed", tail: "vite exploded\nline 2" });
    expect(job.steps.find((s) => s.id === "restart")?.state).toBe("pending");
    await new Promise((x) => setTimeout(x, 400));
    expect(relaunched).toHaveLength(0);
    expect(stopped).toHaveLength(0);
  });

  it("stops at a failed fast-forward before building anything", async () => {
    const f = fake({ "git merge": bad("fatal: Not possible to fast-forward") });
    const { r } = make(f);
    await r.start({ pull: true });
    const job = await finish(r);
    expect(job.steps.find((s) => s.id === "pull")?.state).toBe("failed");
    expect(f.calls.some((c) => c.startsWith("npm"))).toBe(false);
  });

  it("pulls nothing and still redeploys a dirty checkout when nothing is behind", async () => {
    const f = fake({}, { head: ["aaa"], dirty: true, counts: "3\t0" });
    const { r } = make(f);
    await r.start({ pull: true });
    const job = await finish(r);
    expect(job.state).toBe("restarting");
    expect(job.steps.find((s) => s.id === "pull")?.state).toBe("done");
  });

  it("looks again after the fetch, because the numbers it started from may be old", async () => {
    const inner = fake({}, { head: ["a"], dirty: true });
    let fetched = false;
    const run: Run = async (bin, args, o) => {
      const key = [bin, ...args].join(" ");
      if (key.startsWith("git fetch")) fetched = true;
      if (key.startsWith("git rev-list")) {
        inner.calls.push(key);
        return ok(fetched ? "0\t2\n" : "0\t0\n");
      }
      return inner.run(bin, args, o);
    };
    const { r } = make({ calls: inner.calls, run });
    await r.start({ pull: true });
    const job = await finish(r);
    expect(job.state).toBe("failed");
    expect(job.steps.find((s) => s.id === "pull")?.state).toBe("failed");
    expect(job.error).toMatch(/uncommitted/);
    expect(inner.calls.some((c) => c.startsWith("git merge") || c.startsWith("npm"))).toBe(false);
  });

  it.each([
    ["dirty (origin has newer commits)", { head: ["a"], dirty: true, counts: "0\t2" }, /uncommitted/],
    ["diverged", { head: ["a"], counts: "2\t3" }, /diverged/],
    ["no upstream", { head: ["a"], upstream: "" }, /does not track/],
    ["detached HEAD", { head: ["a"], branch: "" }, /not on a branch/],
  ])("refuses a pull on a %s checkout without changing anything", async (_n, state, message) => {
    const f = fake({}, state);
    const { r } = make(f);
    await expect(r.start({ pull: true })).rejects.toThrow(message);
    expect(f.calls.some((c) => /^(git (fetch|merge)|npm)/.test(c))).toBe(false);
    expect((await r.status()).job).toBeNull();
  });

  it("refuses a second job while one is running", async () => {
    let release: (v: RunResult) => void = () => undefined;
    const f = fake();
    const slow: Run = (bin, args, o) => (bin === "npm" ? new Promise<RunResult>((res) => (release = res)) : f.run(bin, args, o));
    const { r } = make({ ...f, run: slow });
    await r.start({ pull: false });
    await new Promise((x) => setTimeout(x, 20));
    await expect(r.start({ pull: false })).rejects.toMatchObject({ code: "busy" });
    release(ok());
    await finish(r);
  });

  it("is not supported outside a checkout, and says so", async () => {
    const { r } = make(fake(), { supportCheck: () => false });
    const s = await r.status();
    expect(s.supported).toBe(false);
    expect(s.reason).toMatch(/not running from a git checkout/);
    await expect(r.start({ pull: true })).rejects.toBeInstanceOf(RedeployRefused);
  });

  it("reports the running commit as the one at startup, and drift from origin", async () => {
    const f = fake({}, { head: ["aaa1111"], counts: "0\t3" });
    const { r } = make(f);
    await r.init();
    const s = await r.status({ refresh: true });
    expect(s).toMatchObject({ runningCommit: "aaa1111", headCommit: "aaa1111", ahead: 0, behind: 3, branch: "main", upstream: "origin/main", dirty: false });
    expect(f.calls).toContain("git fetch --quiet");
  });
});

describe("redeploy routes", () => {
  const HOST = "127.0.0.1:4400";
  const TOKEN = "t".repeat(43);
  let base: string;
  let app: ReturnType<typeof createApp>;
  let f: Fake;

  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), "sf-redeploy-api-"));
    const home = await FactoryHome.init(path.join(base, "home"));
    f = fake();
    app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, redeployer: make(f).r });
  });
  afterEach(() => rm(base, { recursive: true, force: true }));

  const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) =>
    app.request(url, { method, headers: { host: HOST, ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });

  it("needs the token and the right host", async () => {
    expect((await call("GET", "/api/system/redeploy", undefined, {})).status).toBe(401);
    expect((await call("POST", "/api/system/redeploy", { pull: false, confirm: true }, {})).status).toBe(401);
    const wrongHost = await app.request("/api/system/redeploy", { headers: { host: "evil.example", authorization: `Bearer ${TOKEN}` } });
    expect(wrongHost.status).toBe(403);
    expect(f.calls.some((c) => c.startsWith("npm"))).toBe(false);
  });

  it("requires confirm and takes nothing but pull and confirm", async () => {
    for (const body of [{ pull: true }, { pull: true, confirm: false }, { pull: true, confirm: true, cmd: "rm -rf /" }, { confirm: true }, { pull: "yes", confirm: true }]) {
      expect((await call("POST", "/api/system/redeploy", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(f.calls.some((c) => c.startsWith("npm"))).toBe(false);
  });

  it("starts a job with 202 and a second one is 409", async () => {
    const res = await call("POST", "/api/system/redeploy", { pull: false, confirm: true });
    expect(res.status).toBe(202);
    expect(((await res.json()) as any).state).toBe("running");
    const again = await call("POST", "/api/system/redeploy", { pull: false, confirm: true });
    expect(again.status).toBe(409);
    expect(((await again.json()) as any).code).toBe("busy");
  });

  it("explains a refusal with 409 and adds boot_id to the health check", async () => {
    const dirty = fake({}, { head: ["a"], dirty: true, counts: "0\t1" });
    const home = await FactoryHome.open(path.join(base, "home"));
    const r = make(dirty).r;
    app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, redeployer: r });
    const res = await call("POST", "/api/system/redeploy", { pull: true, confirm: true });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toMatch(/uncommitted/);
    expect(((await (await call("GET", "/api/health")).json()) as any).boot_id).toBe(r.bootId);
  });

  it("says it is not available when the server has no redeployer", async () => {
    const home = await FactoryHome.open(path.join(base, "home"));
    app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null });
    expect(((await (await call("GET", "/api/system/redeploy")).json()) as any).supported).toBe(false);
    expect((await call("POST", "/api/system/redeploy", { pull: false, confirm: true })).status).toBe(409);
  });
});

describe("redeploy against real git", () => {
  let base: string;
  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), "sf-redeploy-git-"));
  });
  afterEach(() => rm(base, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: "pipe" });

  it("fast-forwards a checkout to what origin has, then builds", async () => {
    const origin = path.join(base, "origin.git");
    const work = path.join(base, "work");
    const clone = path.join(base, "clone with space");
    git(base, "init", "--bare", "-b", "main", origin);
    git(base, "clone", origin, work);
    await writeFile(path.join(work, "a.txt"), "one");
    git(work, "add", ".");
    git(work, "commit", "-m", "one");
    git(work, "push", "origin", "HEAD:main");
    git(base, "clone", origin, clone);
    await writeFile(path.join(work, "a.txt"), "two");
    git(work, "commit", "-am", "two");
    git(work, "push", "origin", "HEAD:main");

    const calls: string[] = [];
    const run: Run = (bin, args, o) => {
      if (bin === "npm") {
        calls.push(args.join(" "));
        return Promise.resolve(ok());
      }
      return runCommand(bin, args, o);
    };
    const r = new Redeployer({ root: clone, run, supportCheck: () => true,
    depsStale: () => false, relaunch: () => undefined, spec: () => ({ command: "x", args: [], cwd: clone, env: {}, pid: 1, port: 1, logDir: base }), stop: () => undefined });
    await r.init();
    const before = await r.status({ refresh: true });
    expect(before).toMatchObject({ behind: 1, ahead: 0, dirty: false });
    await r.start({ pull: true });
    const job = await finish(r);
    expect(job.state).toBe("restarting");
    expect(await readFile(path.join(clone, "a.txt"), "utf8")).toBe("two");
    expect(calls).toEqual(["run build"]);
    const after = await r.status();
    expect(after.headCommit).not.toBe(after.runningCommit);
    expect(after.behind).toBe(0);
  });

  /** An origin with one commit, a clone of it with an uncommitted edit to a.txt, and a way for someone else to push to origin. */
  async function dirtyClone() {
    const origin = path.join(base, "o.git");
    const clone = path.join(base, "c");
    const other = path.join(base, "other");
    git(base, "init", "--bare", "-b", "main", origin);
    git(base, "clone", origin, clone);
    await writeFile(path.join(clone, "a.txt"), "one");
    git(clone, "add", ".");
    git(clone, "commit", "-m", "one");
    git(clone, "push", "-u", "origin", "HEAD:main");
    git(base, "clone", origin, other);
    await writeFile(path.join(clone, "a.txt"), "edited");
    const calls: string[] = [];
    const run: Run = (bin, args, o) => {
      if (bin === "npm") {
        calls.push(args.join(" "));
        return Promise.resolve(ok());
      }
      return runCommand(bin, args, o);
    };
    const r = new Redeployer({ root: clone, run, supportCheck: () => true,
    depsStale: () => false, relaunch: () => undefined, spec: () => ({ command: "x", args: [], cwd: clone, env: {}, pid: 1, port: 1, logDir: base }), stop: () => undefined });
    await r.init();
    const pushFromElsewhere = async () => {
      await writeFile(path.join(other, "b.txt"), "new");
      git(other, "add", ".");
      git(other, "commit", "-m", "two");
      git(other, "push", "origin", "HEAD:main");
    };
    return { clone, r, calls, pushFromElsewhere };
  }

  it("redeploys a dirty checkout when nothing is behind, and leaves the edit alone", async () => {
    const { clone, r, calls } = await dirtyClone();
    expect(await r.status({ refresh: true })).toMatchObject({ dirty: true, behind: 0 });
    await r.start({ pull: true });
    expect((await finish(r)).state).toBe("restarting");
    expect(await readFile(path.join(clone, "a.txt"), "utf8")).toBe("edited");
    expect(calls).toEqual(["run build"]);
  });

  it("refuses a dirty checkout that origin has moved past, and leaves its file alone", async () => {
    const { clone, r, pushFromElsewhere } = await dirtyClone();
    await pushFromElsewhere();
    expect(await r.status({ refresh: true })).toMatchObject({ dirty: true, behind: 1 });
    const head = git(clone, "rev-parse", "HEAD");
    await expect(r.start({ pull: true })).rejects.toThrow(/uncommitted/);
    expect(await readFile(path.join(clone, "a.txt"), "utf8")).toBe("edited");
    expect(git(clone, "rev-parse", "HEAD")).toBe(head);
  });

  it("refuses a dirty checkout that origin moved past after the last look, and leaves its file alone", async () => {
    const { clone, r, calls, pushFromElsewhere } = await dirtyClone();
    expect(await r.status({ refresh: true })).toMatchObject({ dirty: true, behind: 0 });
    await pushFromElsewhere();
    const head = git(clone, "rev-parse", "HEAD");
    await r.start({ pull: true });
    const job = await finish(r);
    expect(job.state).toBe("failed");
    expect(job.error).toMatch(/uncommitted/);
    expect(await readFile(path.join(clone, "a.txt"), "utf8")).toBe("edited");
    expect(git(clone, "rev-parse", "HEAD")).toBe(head);
    expect(calls).toEqual([]);
  });
});

describe("relaunch helper", () => {
  let base: string;
  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), "sf-relaunch-"));
  });
  afterEach(() => rm(base, { recursive: true, force: true }));

  it("waits for the old process to end, starts the new command, and logs that it answers", async () => {
    // A stand-in server for the replacement: answers /api/health on a free port.
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as { port: number }).port;
    await new Promise((r) => probe.close(r));
    const script = path.join(base, "server.mjs");
    await writeFile(script, `import http from "node:http"; import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(path.join(base, "started"))}, "yes"); http.createServer((q,s)=>s.end("{}")).listen(${port}, "127.0.0.1");`);

    const old = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 600)"], { stdio: "ignore" });
    const oldExit = new Promise((r) => old.once("exit", r));
    const logFile = path.join(base, "logs", "serve.log");
    await mkdir(path.dirname(logFile), { recursive: true });
    const spec: RelaunchSpec = { command: process.execPath, args: [script], cwd: base, env: process.env, pid: old.pid as number, port, logFile };
    const helper = spawn(process.execPath, ["-e", RELAUNCH_SCRIPT, JSON.stringify(spec)], { stdio: "ignore" });
    const helperExit = new Promise((r) => helper.once("exit", r));

    await oldExit;
    await helperExit;
    const log = await readFile(logFile, "utf8");
    expect(log).toMatch(/started pid \d+/);
    expect(log).toMatch(new RegExp(`the new server answers on port ${port}`));
    expect(await readFile(path.join(base, "started"), "utf8")).toBe("yes");
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    // clean up the replacement
    const m = /started pid (\d+)/.exec(log);
    if (m) process.kill(Number(m[1]), "SIGTERM");
  });

  it("logs why when the command cannot be started, without waiting for a server that will never come", async () => {
    const logFile = path.join(base, "serve.log");
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 3000)"], { stdio: "ignore" });
    sleeper.kill("SIGKILL");
    await new Promise((r) => sleeper.once("exit", r));
    const spec: RelaunchSpec = { command: "/definitely/not/a/command", args: [], cwd: base, env: process.env, pid: sleeper.pid as number, port: 1, logFile };
    const helper = spawn(process.execPath, ["-e", RELAUNCH_SCRIPT, JSON.stringify(spec)], { stdio: "ignore" });
    await new Promise((r) => helper.once("exit", r));
    expect(await readFile(logFile, "utf8")).toMatch(/could not start/);
  });
});
