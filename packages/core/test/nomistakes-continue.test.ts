import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type DispatchRequest,
  FactoryError,
  FactoryHome,
  type FleetSnapshot,
  GateService,
  GithubError,
  type LedgerRecord,
  type MissionRunner,
  NoMistakesClient,
  PipelineService,
  type PreflightCheck,
  type PullRequestInfo,
  parseLedgerRecord,
  readStageEvents,
  saveProject,
  setLocalPath,
  writeItemFile,
} from "../src";
import { testPath } from "./fake-firstmate";
import { fakeNoMistakes } from "./fake-nomistakes";
import { readFixture } from "./fixtures";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const RUN = "01M8926RWTKKZYSHX4XNC4BHDD";
const PR = "https://github.com/acme/web/pull/7";
const GONE = { target: "firstmate:fm-x", exists: false, status: "absent" };
const ALIVE = { ...GONE, exists: true, status: "unknown" };

class FakeRunner implements MissionRunner {
  rows: FleetSnapshot["tasks"] = [];
  prChecks: [string, string][] = [];
  retired: string[] = [];
  async preflight(): Promise<PreflightCheck[]> {
    return [];
  }
  async dispatch(req: DispatchRequest) {
    return { task: req.task, window: "w", worktree: "/tmp/w" };
  }
  async steer() {}
  async peek() {
    return "";
  }
  async control() {}
  async pressKey() {}
  async teardown() {}
  async retire(task: string) {
    this.retired.push(task);
  }
  async prCheck(task: string, pr: string) {
    this.prChecks.push([task, pr]);
  }
  async prMerge() {}
  async readReport() {
    return "# plan";
  }
  async board() {
    return null;
  }
  async snapshot(): Promise<FleetSnapshot> {
    return { schema: "fm-fleet-snapshot.v1", generated: "t", tasks: this.rows };
  }
}

let ts = 1_795_700_000;
const rec = (r: Record<string, unknown>): LedgerRecord => {
  const parsed = parseLedgerRecord({ v: 1, ts: ts++, ...r });
  if (!parsed) throw new Error("bad record");
  return parsed;
};
const status = (task: string, state: string, text = " ") => rec({ event: "task.status", task, state, key: null, text });
const statuses = (v: { state: { stages: Record<string, { status: string }> } }) => Object.fromEntries(Object.entries(v.state.stages).map(([k, s]) => [k, s.status]));

/** The status of a run that got through push and the pull request and is watching CI, which is what the daemon prints for the runs a restart interrupted. */
function finishedRun(branch: string, pr: string | null = PR): string {
  let text = readFixture("nm-axi-status.checks-passed.toon").replace("01M893YKM148B95R9AN2JNNXWP", RUN).replace("feature/multiply", branch);
  text = pr ? text.replace(/pr: ".*"/, `pr: "${pr}"`) : text.replace(/ {2}pr: ".*"\n/, "");
  return text;
}

async function setup(github?: { pullRequest(url: string): Promise<PullRequestInfo> } | null) {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await setLocalPath(home, "acme-web", path.join(base, "code"));
  const runner = new FakeRunner();
  const pipeline = new PipelineService({ home, runner, globalSkillsDir: path.join(base, "skills") });
  const fake = await fakeNoMistakes(home, base);
  await fake.daemonUp();
  const client = new NoMistakesClient({ home, env: { PATH: testPath(fake.bin) } });
  const info: { value: PullRequestInfo } = { value: { state: "merged", draft: false, checks: "none" } };
  const reader = github === null ? undefined : (github ?? { pullRequest: async () => info.value });
  const gate = new GateService({ home, client, pipeline, runner, cacheMs: 0, ...(reader ? { github: reader } : {}) });
  return { base, home, runner, pipeline, fake, gate, info };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

/** An item whose build is finished and whose gate was going when its worker's terminal disappeared. The run it started is known to the item. */
async function lostGate(ctx: Ctx, opts: { status?: string; branch?: string } = {}) {
  const item = (await ctx.pipeline.create({ project: "acme-web", title: "Add login", idea: "Let people sign in." })).item;
  await ctx.pipeline.start(item.id);
  await ctx.pipeline.handleRecords([status(`${item.id}-plan`, "done", " plan written")]);
  await ctx.pipeline.approve(item.id, "build");
  const task = `${item.id}-build`;
  await ctx.pipeline.handleRecords([status(task, "done", " build finished")]);
  await writeItemFile(ctx.home, item, "gate.json", `${JSON.stringify({ run: RUN })}\n`);
  await ctx.fake.put(`status.${RUN}.toon`, opts.status ?? finishedRun(`fm/${task}`));
  ctx.runner.rows = [{ id: task, kind: "ship", branch: opts.branch ?? `fm/${task}`, endpoint: GONE, paths: { worktree: { path: null, present: false } } } as FleetSnapshot["tasks"][number]];
  await ctx.pipeline.reconcile();
  return { item, id: item.id, task };
}
const notes = async (ctx: Ctx, id: string) => (await readStageEvents(ctx.home, (await ctx.pipeline.get(id)).item)).flatMap((e) => (e.type === "note" ? [e.text] : []));

describe("whether a lost gate can be gone on from", () => {
  it("can, when its run got through the pull request step and GitHub says the pull request is merged", async () => {
    const ctx = await setup();
    const { id, task } = await lostGate(ctx);
    expect(await ctx.gate.continuation(id)).toEqual({ available: true, reason: null, pr: PR, state: "merged", branch: `fm/${task}` });
  });

  it("can, when the pull request is open with no checks, as on a repository with no workflows, or with checks that all passed", async () => {
    for (const checks of ["none", "passed"] as const) {
      const ctx = await setup();
      const { id } = await lostGate(ctx);
      ctx.info.value = { state: "open", draft: false, checks };
      expect(await ctx.gate.continuation(id), checks).toMatchObject({ available: true, state: "open", pr: PR });
    }
  });

  it.each([
    ["a check that is still running", { state: "open", draft: false, checks: "pending" }, /still running/],
    ["a check that is failing", { state: "open", draft: false, checks: "failed" }, /failing/],
    ["a draft", { state: "open", draft: true, checks: "none" }, /draft/],
    ["a pull request that was closed", { state: "closed", draft: false, checks: "none" }, /closed without being merged/],
  ] as const)("cannot, with %s", async (_n, info, why) => {
    const ctx = await setup();
    const { id } = await lostGate(ctx);
    ctx.info.value = info;
    expect(await ctx.gate.continuation(id)).toMatchObject({ available: false, reason: expect.stringMatching(why), pr: PR });
  });

  it("cannot when the run has no pull request, or has not got as far as opening one, or is waiting at a gate", async () => {
    const noPr = await setup();
    const a = await lostGate(noPr, { status: finishedRun("fm/x", null) });
    expect(await noPr.gate.continuation(a.id)).toMatchObject({ available: false, reason: expect.stringContaining("has not opened a pull request"), pr: null });

    const early = await setup();
    const b = await lostGate(early, { status: finishedRun("fm/x").replace("push,completed", "push,running") });
    expect(await early.gate.continuation(b.id)).toMatchObject({ available: false, reason: expect.stringContaining("has not got as far") });
    const noPrStep = await setup();
    const c = await lostGate(noPrStep, { status: finishedRun("fm/x").replace("    pr,completed", "    pr,running") });
    expect(await noPrStep.gate.continuation(c.id)).toMatchObject({ available: false, reason: expect.stringContaining("has not got as far") });

    // A run parked at a gate that waits for a person has not done its part, even if it carries a pull request from earlier.
    const parked = await setup();
    const gateDoc = readFixture("nm-axi-status.gate-review.toon").replace("01M8926RWTKKZYSHX4XNC4BHDD", RUN).replace("  head: d0f7322d\n", `  head: d0f7322d\n  pr: "${PR}"\n`).replace("push,pending", "push,completed").replace("    pr,pending", "    pr,completed");
    const d = await lostGate(parked, { status: gateDoc });
    expect(await parked.gate.continuation(d.id)).toMatchObject({ available: false, reason: expect.stringContaining("has not got as far") });
  });

  it("cannot when the gate's own run cannot be read, GitHub cannot be read, or there is no way to read it", async () => {
    const lostRun = await setup();
    const a = await lostGate(lostRun);
    await writeItemFile(lostRun.home, (await lostRun.pipeline.get(a.id)).item, "gate.json", `${JSON.stringify({ run: "01M89ZZZZZZZZZZZZZZZZZZZZZ" })}\n`);
    expect(await lostRun.gate.continuation(a.id)).toMatchObject({ available: false });

    const down = await setup({ pullRequest: async () => { throw new GithubError("github-unavailable", "gh is not signed in. Run `gh auth login`", "signed-out"); } });
    const b = await lostGate(down);
    expect(await down.gate.continuation(b.id)).toMatchObject({ available: false, reason: "GitHub could not be read: gh is not signed in. Run `gh auth login`", pr: PR });

    const none = await setup(null);
    const c = await lostGate(none);
    expect(await none.gate.continuation(c.id)).toMatchObject({ available: false, reason: expect.stringContaining("GitHub cannot be read from here") });
  });

  it("cannot while the worker is there", async () => {
    const ctx = await setup();
    const { id, task } = await lostGate(ctx);
    ctx.runner.rows = [{ id: task, kind: "ship", endpoint: ALIVE } as FleetSnapshot["tasks"][number]];
    await ctx.pipeline.reconcile();
    expect(await ctx.gate.continuation(id)).toMatchObject({ available: false, reason: expect.stringContaining("not gone") });
  });
});

describe("going on from the pull request", () => {
  it("finishes the item when the pull request is merged: gate passed, PR ready, merged, and says so in the log", async () => {
    const ctx = await setup();
    const { id, task } = await lostGate(ctx);
    const view = await ctx.gate.continueFromPullRequest(id);

    expect(statuses(view)).toMatchObject({ build: "done", gate: "done", pr_ci: "done", merge: "done" });
    expect(view.state).toMatchObject({ current: null, pr: PR });
    expect(view.state.stages.merge.task).toBe(task);
    expect(view.lost).toBeNull();
    expect((await notes(ctx, id)).at(-1)).toBe(`Continued from the pull request ${PR}, which is merged on GitHub: the gate worker was gone, but the gate had finished and opened it`);
    expect((await ctx.pipeline.list())[0]?.attention).toBeNull();
  });

  it("moves an item whose pull request is open on to PR and CI, and has firstmate follow the pull request", async () => {
    const ctx = await setup();
    ctx.info.value = { state: "open", draft: false, checks: "none" };
    const { id, task } = await lostGate(ctx);
    const view = await ctx.gate.continueFromPullRequest(id);

    expect(statuses(view)).toMatchObject({ build: "done", gate: "done", pr_ci: "running", merge: "pending" });
    expect(view.state.pr).toBe(PR);
    expect(ctx.runner.prChecks).toEqual([[task, PR]]);
    expect((await notes(ctx, id)).at(-1)).toContain("GitHub shows no failing checks on it");

    // Firstmate then says the pull request is ready, as it does after a worker's hand-off, and the item reaches the merge.
    await ctx.pipeline.handleRecords([rec({ event: "task.pr_ready", task, pr: PR })]);
    expect(statuses(await ctx.pipeline.get(id))).toMatchObject({ pr_ci: "done", merge: "awaiting-approval" });
  });

  it("does it for a worker of a later round, whose task is the round's own", async () => {
    const ctx = await setup();
    const item = (await ctx.pipeline.create({ project: "acme-web", title: "Add login", idea: "Let people sign in." })).item;
    await ctx.pipeline.start(item.id);
    await ctx.pipeline.handleRecords([status(`${item.id}-plan`, "done", " plan written")]);
    await ctx.pipeline.approve(item.id, "build");
    const first = `${item.id}-build`;
    const PR1 = "https://github.com/acme/web/pull/3";
    await ctx.pipeline.handleRecords([status(first, "done", ` PR ${PR1} checks green`), rec({ event: "task.pr_ready", task: first, pr: PR1 })]);
    await ctx.pipeline.approve(item.id, "merge");
    await ctx.pipeline.handleRecords([rec({ event: "task.merged", task: first, via: "pr", pr: PR1 })]);
    await ctx.pipeline.continueItem(item.id, "one more thing");
    const second = `${item.id}-build-2`;
    await ctx.pipeline.handleRecords([status(second, "done", " build finished")]);
    await writeItemFile(ctx.home, item, "gate.json", `${JSON.stringify({ run: RUN })}\n`);
    await ctx.fake.put(`status.${RUN}.toon`, finishedRun(`fm/${second}`));
    ctx.runner.rows = [{ id: second, kind: "ship", branch: `fm/${second}`, endpoint: GONE } as FleetSnapshot["tasks"][number]];
    await ctx.pipeline.reconcile();
    expect((await ctx.pipeline.get(item.id)).lost).toMatchObject({ stage: "gate", task: second });

    const view = await ctx.gate.continueFromPullRequest(item.id);
    expect(view.state).toMatchObject({ round: 2, current: null, pr: PR });
    expect(statuses(view)).toMatchObject({ build: "done", gate: "done", pr_ci: "done", merge: "done" });
  });

  it("does nothing when GitHub says it cannot be gone on from", async () => {
    const ctx = await setup();
    ctx.info.value = { state: "open", draft: false, checks: "failed" };
    const { id } = await lostGate(ctx);
    await expect(ctx.gate.continueFromPullRequest(id)).rejects.toMatchObject({ code: "pipeline-invalid", message: expect.stringContaining("failing") });
    expect(statuses(await ctx.pipeline.get(id))).toMatchObject({ gate: "running", pr_ci: "pending" });
    expect(ctx.runner.prChecks).toEqual([]);
  });

  it("does nothing when the worker came back after the screen last looked", async () => {
    const ctx = await setup();
    const { id, task } = await lostGate(ctx);
    // The look that the screen shows says it is gone, and the look made for the click says it is not.
    const github = { pullRequest: async (): Promise<PullRequestInfo> => {
      ctx.runner.rows = [{ id: task, kind: "ship", endpoint: ALIVE } as FleetSnapshot["tasks"][number]];
      return { state: "merged", draft: false, checks: "none" };
    } };
    const gate = new GateService({ home: ctx.home, client: new NoMistakesClient({ home: ctx.home, env: { PATH: testPath(ctx.fake.bin) } }), pipeline: ctx.pipeline, runner: ctx.runner, cacheMs: 0, github });
    await expect(gate.continueFromPullRequest(id)).rejects.toMatchObject({ code: "pipeline-invalid", message: expect.stringContaining("not gone") });
    expect(statuses(await ctx.pipeline.get(id))).toMatchObject({ gate: "running", pr_ci: "pending", merge: "pending" });
  });

  it("refuses a pull request that is not in this project's repository, even when GitHub says it is merged", async () => {
    for (const pr of ["https://github.com/evil/web/pull/7", "https://github.com/acme/other/pull/7", "https://github.com/acme/web/pull/7/files"]) {
      const ctx = await setup();
      const { id } = await lostGate(ctx, { status: finishedRun("fm/x", pr) });
      await expect(ctx.pipeline.continueLostGate(id, { pr, merged: true, branch: null }), pr).rejects.toMatchObject({ code: "pipeline-invalid" });
      expect(statuses(await ctx.pipeline.get(id))).toMatchObject({ gate: "running", merge: "pending" });
    }
    // The owner and the repository are compared the way GitHub does, without regard to case.
    const ok = await setup();
    const { id } = await lostGate(ok);
    await ok.pipeline.continueLostGate(id, { pr: "https://github.com/ACME/Web/pull/7", merged: true, branch: null });
    expect(statuses(await ok.pipeline.get(id)).merge).toBe("done");
  });

  it("refuses a run that is for another branch than the worker's", async () => {
    const ctx = await setup();
    const { id, task } = await lostGate(ctx);
    await expect(ctx.pipeline.continueLostGate(id, { pr: PR, merged: true, branch: "fm/some-other-task" })).rejects.toMatchObject({ code: "pipeline-invalid", message: expect.stringContaining("another branch") });
    expect(statuses(await ctx.pipeline.get(id)).merge).toBe("pending");
    // The same branch, and a run that does not say which branch, are fine.
    await ctx.pipeline.continueLostGate(id, { pr: PR, merged: true, branch: `fm/${task}` });
    expect(statuses(await ctx.pipeline.get(id)).merge).toBe("done");
  });

  it("refuses, through the gate service, a run that is for another branch than the worker's", async () => {
    const ctx = await setup();
    const { id } = await lostGate(ctx, { status: finishedRun("fm/some-other-task") });
    // The run looks fine and GitHub says it is merged, but it is not this worker's run.
    expect(await ctx.gate.continuation(id)).toMatchObject({ available: true, branch: "fm/some-other-task" });
    await expect(ctx.gate.continueFromPullRequest(id)).rejects.toMatchObject({ code: "pipeline-invalid", message: expect.stringContaining("another branch") });
    expect(statuses(await ctx.pipeline.get(id))).toMatchObject({ gate: "running", merge: "pending" });
  });

  it("refuses an item that is not at a gate whose worker is gone", async () => {
    const ctx = await setup();
    const item = (await ctx.pipeline.create({ project: "acme-web", title: "Add login", idea: "Let people sign in." })).item;
    await expect(ctx.pipeline.continueLostGate(item.id, { pr: PR, merged: true, branch: null })).rejects.toMatchObject({ code: "pipeline-invalid", message: expect.stringContaining("not gone") });
    await expect(ctx.gate.continueFromPullRequest(item.id)).rejects.toMatchObject({ code: "pipeline-invalid" });
    await expect(ctx.gate.continueFromPullRequest("w-00000000")).rejects.toBeInstanceOf(FactoryError);
  });

  it("keeps the worker's words out of the log", async () => {
    const ctx = await setup();
    const { id } = await lostGate(ctx);
    await ctx.gate.continueFromPullRequest(id);
    expect(JSON.stringify((await ctx.pipeline.get(id)).events)).not.toContain("checks green");
  });
});
