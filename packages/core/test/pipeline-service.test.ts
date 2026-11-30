import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  addFileToEntry,
  createFolderReference,
  FactoryError,
  FactoryHome,
  GATE_ANSWER_NOTE,
  MESSAGE_NOTE,
  OUTSIDE_ANSWER_NOTE,
  type DispatchRequest,
  type FleetSnapshot,
  type CleanupResult,
  type LavishOptions,
  type LedgerRecord,
  type MissionRunner,
  type PipelineEvent,
  type PreflightCheck,
  PipelineService,
  type TidyOutcome,
  type TidyReason,
  addReference,
  createFileReference,
  createUrlReference,
  deleteReference,
  parseLedgerRecord,
  planTaskDir,
  readStageEvents,
  saveProject,
  setLocalPath,
  setReferenceThumbnail,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const PR = "https://github.com/acme/web/pull/7";

class FakeRunner implements MissionRunner {
  calls: { op: string; args: unknown[] }[] = [];
  dispatchError: Error | null = null;
  failing = new Set<string>();
  report: string | null = "# The plan\n\n1. Add the login route.\n2. Add tests.";
  snapshotRows: FleetSnapshot["tasks"] = [];

  private note(op: string, ...args: unknown[]) {
    this.calls.push({ op, args });
    if (this.failing.has(op)) throw new FactoryError("mission-failed", `${op} failed`);
  }
  of(op: string) {
    return this.calls.filter((c) => c.op === op);
  }

  checks: PreflightCheck[] = [{ id: "firstmate", ok: true, required: true, detail: "ok" }];
  async preflight(): Promise<PreflightCheck[]> {
    return this.checks;
  }
  async dispatch(req: DispatchRequest) {
    this.calls.push({ op: "dispatch", args: [req] });
    if (this.dispatchError) throw this.dispatchError;
    return { task: req.task, window: "w", worktree: "/tmp/w" };
  }
  async steer(task: string, text: string, opts?: { resolveKey?: string }) {
    this.note("steer", task, text, opts?.resolveKey);
  }
  /** What the worker's terminal shows. */
  pane = "pane output";
  /** Runs for each key pressed, so a test can make the screen react like a dialog does. */
  onKey: ((key: string) => void) | null = null;
  async peek(task: string, lines?: number) {
    this.note("peek", task, lines);
    return this.pane;
  }
  async pressKey(task: string, key: string) {
    this.note("pressKey", task, key);
    this.onKey?.(key);
  }
  async control(task: string, action: string) {
    this.note("control", task, action);
  }
  async teardown(task: string) {
    this.note("teardown", task);
  }
  /** Runs while a task is being retired, so a test can look at what is still there. */
  onRetire: (() => Promise<void>) | null = null;
  async retire(task: string) {
    this.note("retire", task);
    await this.onRetire?.();
  }
  async prCheck(task: string, pr: string) {
    this.note("prCheck", task, pr);
  }
  async prMerge(task: string, pr: string) {
    this.note("prMerge", task, pr);
  }
  async readReport(task: string) {
    this.note("readReport", task);
    return this.report;
  }
  /** The Lavish page the worker has open. */
  boardOpen: { url: string; page: string } | null = null;
  async board(task: string) {
    this.note("board", task);
    return this.boardOpen;
  }
  async snapshot(): Promise<FleetSnapshot> {
    return { schema: "fm-fleet-snapshot.v1", generated: "t", tasks: this.snapshotRows };
  }
}

/** Asks the first mate to tear down what has finished, as the real one does, and says what it was asked and whether the plan was in the item by then. */
class FakeHousekeeping {
  calls: [string, TidyReason][] = [];
  outcome: TidyOutcome = "asked";
  error: Error | null = null;
  /** Reads the saved plan when it is asked, because a scout's checkout goes with the scout. */
  readPlan: (() => Promise<string | null>) | null = null;
  planAtCall: (string | null)[] = [];
  async tidy(task: string, reason: TidyReason): Promise<TidyOutcome> {
    this.calls.push([task, reason]);
    this.planAtCall.push((await this.readPlan?.()) ?? null);
    if (this.error) throw this.error;
    return this.outcome;
  }
}

/** Tears finished workers down, as the real one does, and says what it was asked. A test can make it slow, or make firstmate refuse. */
class FakeCleanup {
  calls: [string, TidyReason][] = [];
  next: CleanupResult | null = { outcome: "done" };
  hold: Promise<void> | null = null;
  async tidy(task: string, reason: TidyReason): Promise<CleanupResult | null> {
    this.calls.push([task, reason]);
    await this.hold;
    return this.next;
  }
}

async function setup(opts: { housekeeping?: boolean; cleanup?: boolean; lavish?: LavishOptions } = {}) {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await setLocalPath(home, "acme-web", path.join(base, "code"));
  const runner = new FakeRunner();
  const published: PipelineEvent[] = [];
  const housekeeping = new FakeHousekeeping();
  const cleanup = new FakeCleanup();
  const service = new PipelineService({
    home,
    runner,
    globalSkillsDir: path.join(base, "skills"),
    publish: (e) => published.push(e),
    sleep: async () => {},
    ...(opts.housekeeping ? { housekeeping } : {}),
    ...(opts.cleanup ? { cleanup } : {}),
    ...(opts.lavish ? { lavish: opts.lavish } : {}),
  });
  return { base, home, runner, service, published, housekeeping, cleanup };
}

let ts = 1_795_600_000;
const rec = (r: Record<string, unknown>): LedgerRecord => {
  const parsed = parseLedgerRecord({ v: 1, ts: ts++, ...r });
  if (!parsed) throw new Error("bad record");
  return parsed;
};
const dispatched = (task: string, kind = "ship") => rec({ event: "task.dispatched", task, kind, project: "acme-web", harness: "h", model: null });
const status = (task: string, state: string, text = " ", key: string | null = null) => rec({ event: "task.status", task, state, key, text });
const statuses = (v: { state: { stages: Record<string, { status: string }> } }) =>
  Object.fromEntries(Object.entries(v.state.stages).map(([k, s]) => [k, s.status]));

const NEW = { project: "acme-web", title: "Add OAuth login", idea: "Let people sign in with their Google account." };

async function toBuild(ctx: Awaited<ReturnType<typeof setup>>) {
  const item = (await ctx.service.create(NEW)).item;
  await ctx.service.start(item.id);
  await ctx.service.handleRecords([status(`${item.id}-plan`, "done", " plan written")]);
  return item;
}

describe("creating items", () => {
  it("creates an item with its Brief done and the plan next, and tells listeners", async () => {
    const { service, published } = await setup();
    const view = await service.create(NEW);
    expect(view.item).toMatchObject({ project: "acme-web", title: "Add OAuth login", references: [], skills: [] });
    expect(view.item.id).toMatch(/^w-[0-9a-f]{8}$/);
    expect(statuses(view)).toMatchObject({ brief: "done", plan: "pending" });
    expect(view.state.current).toBe("plan");
    expect(published).toEqual([{ type: "item.created", data: { id: view.item.id, project: "acme-web" } }]);

    const list = await service.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: view.item.id, current: "plan", stopped: false });
    expect((await service.list("other")).length).toBe(0);
  });

  it("refuses an unknown project, unknown references, and a project without PR stages", async () => {
    const { home, service } = await setup();
    await expect(service.create({ ...NEW, project: "nope" })).rejects.toMatchObject({ code: "project-invalid" });
    await expect(service.create({ ...NEW, references: ["ref-missing"] })).rejects.toMatchObject({ code: "pipeline-invalid" });
    await saveProject(home, { name: "local", remote: "r", delivery_mode: "local-only" });
    await expect(service.create({ ...NEW, project: "local" })).rejects.toMatchObject({ code: "pipeline-invalid" });
    await expect(service.create({ ...NEW, title: "  " })).rejects.toThrow();
    await expect(service.get("w-00000000")).rejects.toMatchObject({ code: "item-not-found" });
    await expect(service.get("../x")).rejects.toMatchObject({ code: "item-not-found" });
  });
});

describe("Plan", () => {
  it("starts a scout with a brief made from the idea, and does not start twice", async () => {
    const { service, runner } = await setup();
    const { item } = await service.create(NEW);
    const view = await service.start(item.id);

    const [call] = runner.of("dispatch");
    const req = call?.args[0] as DispatchRequest;
    expect(req).toMatchObject({ task: `${item.id}-plan`, role: "plan" });
    expect(req.taskText).toBe("Add OAuth login\n\nLet people sign in with their Google account.");
    expect(req.specText).toContain("Do not change any code");
    expect(statuses(view).plan).toBe("running");
    expect(view.state.stages.plan.task).toBe(`${item.id}-plan`);

    await expect(service.start(item.id)).rejects.toMatchObject({ code: "pipeline-invalid" });
    expect(runner.of("dispatch")).toHaveLength(1);
  });

  it("keeps the item startable and leaves a note when the scout cannot start", async () => {
    const { service, runner, home } = await setup();
    const { item } = await service.create(NEW);
    runner.dispatchError = new FactoryError("missions-unavailable", "tmux not found at /Users/someone/bin");
    await expect(service.start(item.id)).rejects.toMatchObject({ code: "missions-unavailable" });

    const view = await service.get(item.id);
    expect(statuses(view).plan).toBe("pending");
    const events = await readStageEvents(home, item);
    expect(events.at(-1)).toMatchObject({ type: "note", text: "Could not start the scout (missions-unavailable)" });
    expect(JSON.stringify(events)).not.toContain("/Users/someone"); // error details stay in the response, not in the log

    runner.dispatchError = null;
    expect(statuses(await service.start(item.id)).plan).toBe("running");
  });

  it("saves the scout's report as the plan and asks for approval to build", async () => {
    const { service, runner, published } = await setup();
    const { item } = await service.create(NEW);
    await service.start(item.id);
    published.length = 0;

    await service.handleRecords([dispatched(`${item.id}-plan`, "scout"), status(`${item.id}-plan`, "working", " reading"), status(`${item.id}-plan`, "done", " report ready")]);
    const view = await service.get(item.id);
    expect(statuses(view)).toMatchObject({ plan: "done", build: "awaiting-approval" });
    expect(view.plan).toBe(runner.report);
    expect(view.state.current).toBe("build");
    expect(published.length).toBeGreaterThan(0);
    expect(published.every((e) => e.type === "item.updated" && e.data.id === item.id)).toBe(true);
  });
});

describe("Build", () => {
  it("starts the worker only after a human approves, with the plan, references and skills in its brief", async () => {
    const ctx = await setup();
    await addReference(ctx.home, { id: "ref-0001", kind: "site", title: "Pricing page", url: "https://example.com/pricing", note: "Clear tiers", captured_at: "2026-01-01T00:00:00Z" });
    await mkdir(ctx.home.resolve("skills", "global", "frontend-design"), { recursive: true });
    await writeFile(ctx.home.resolve("skills", "global", "frontend-design", "SKILL.md"), "---\nname: frontend-design\ndescription: Make good interfaces\n---\n");
    const item = (await ctx.service.create({ ...NEW, references: ["ref-0001"], skills: ["frontend-design", "not-installed"] })).item;
    await ctx.service.start(item.id);
    await ctx.service.handleRecords([status(`${item.id}-plan`, "done")]);

    await ctx.service.handleRecords([dispatched(`${item.id}-build`)]);
    expect(statuses(await ctx.service.get(item.id)).build).toBe("awaiting-approval"); // a stray record cannot skip the approval

    const view = await ctx.service.approve(item.id, "build");
    expect(statuses(view).build).toBe("running");
    const req = ctx.runner.of("dispatch").at(-1)?.args[0] as DispatchRequest;
    expect(req).toMatchObject({ task: `${item.id}-build`, role: "build" });
    expect(req.specText).toContain("### Approved plan");
    expect(req.specText).toContain("Add the login route.");
    expect(req.specText).toContain("Pricing page (site) https://example.com/pricing: Clear tiers");
    expect(req.specText).toContain("- frontend-design: Make good interfaces");
    expect(req.specText).not.toContain("not-installed");
  });

  it("tells the worker where a screenshot and an uploaded file are on disk, and leaves out a reference that was deleted", async () => {
    const ctx = await setup();
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels")]);
    const page = await setReferenceThumbnail(ctx.home, (await createUrlReference(ctx.home, { url: "https://example.com/pricing", title: "Pricing page" })).id, png);
    const upload = await createFileReference(ctx.home, { name: "mock.png", data: png, title: "Dashboard mock" });
    const gone = await createUrlReference(ctx.home, { url: "https://example.com/gone", title: "Gone page" });
    // A screenshot that was kept and later lost from the disk is not pointed at.
    const lost = await setReferenceThumbnail(ctx.home, (await createUrlReference(ctx.home, { url: "https://example.com/lost", title: "Lost screenshot page" })).id, png);
    await rm(ctx.home.resolve("references", "files", lost.id, "thumb.png"));
    const item = (await ctx.service.create({ ...NEW, references: [page.id, upload.id, gone.id, lost.id] })).item;
    await ctx.service.start(item.id);
    await ctx.service.handleRecords([status(`${item.id}-plan`, "done")]);
    await deleteReference(ctx.home, gone.id);

    await ctx.service.approve(item.id, "build");
    const spec = (ctx.runner.of("dispatch").at(-1)?.args[0] as DispatchRequest).specText;
    expect(spec).toContain(`Screenshot: ${ctx.home.resolve("references", "files", page.id, "thumb.png")}`);
    expect(spec).toContain(`File: ${ctx.home.resolve("references", "files", upload.id, "mock.png")}`);
    expect(spec).toContain("Pricing page");
    expect(spec).toContain("Dashboard mock");
    expect(spec).not.toContain("Gone page");
    expect(spec).toContain("Lost screenshot page");
    expect(spec).not.toContain(lost.id);
    expect(statuses(await ctx.service.get(item.id)).build).toBe("running");
  });

  it("hands a worker the index of a folder entry, built when the brief is made, and the old bullet for a flat one", async () => {
    const ctx = await setup();
    const flat = await createUrlReference(ctx.home, { url: "https://example.com/pricing", title: "Pricing page", note: "Clear tiers" });
    const folder = await createFolderReference(ctx.home, { title: "Product docs", note: "Read the spec first" });
    await addFileToEntry(ctx.home, folder.id, "spec/overview.md", Buffer.from("# Overview of the product\nmore"));
    await addFileToEntry(ctx.home, folder.id, "data.csv", Buffer.from("a,b\n1,2\n"));
    const item = (await ctx.service.create({ ...NEW, references: [flat.id, folder.id] })).item;
    await ctx.service.start(item.id);
    await ctx.service.handleRecords([status(`${item.id}-plan`, "done")]);
    await ctx.service.approve(item.id, "build");
    const spec = (ctx.runner.of("dispatch").at(-1)?.args[0] as DispatchRequest).specText;
    expect(spec).toContain("- Pricing page (site) https://example.com/pricing: Clear tiers");
    expect(spec).toContain("- Product docs (folder of files): Read the spec first");
    expect(spec).toContain("<workspace-index");
    expect(spec).toContain("spec/ (1 file");
    expect(spec).toContain("data.csv | table |");
    expect(spec).toContain(ctx.home.resolve("references", "files", folder.id));
  });

  it("stays approved and waiting when the worker cannot start, so approving again retries", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    ctx.runner.dispatchError = new FactoryError("mission-failed", "no free slot");
    await expect(ctx.service.approve(item.id, "build")).rejects.toMatchObject({ code: "mission-failed" });
    expect(statuses(await ctx.service.get(item.id)).build).toBe("awaiting-approval");

    ctx.runner.dispatchError = null;
    expect(statuses(await ctx.service.approve(item.id, "build")).build).toBe("running");
  });

  it("refuses approvals for stages that are not waiting", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await expect(ctx.service.approve(item.id, "build")).rejects.toMatchObject({ code: "pipeline-invalid" });
    await expect(ctx.service.approve(item.id, "plan")).rejects.toMatchObject({ code: "pipeline-invalid" });
  });

  it("lets a rejected plan be reopened and approved, so a misclick is not final", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await ctx.service.reject(item.id, "build", "misclick");
    await expect(ctx.service.approve(item.id, "build")).rejects.toMatchObject({ code: "pipeline-invalid", message: expect.stringContaining("Reopen it") });

    const reopened = await ctx.service.reopen(item.id, "build");
    expect(reopened.state).toMatchObject({ stopped: false, rejected: null });
    expect(statuses(reopened).build).toBe("awaiting-approval");
    expect(ctx.runner.of("dispatch").filter((c) => (c.args[0] as DispatchRequest).role === "build")).toHaveLength(0); // reopening starts nothing

    expect(statuses(await ctx.service.approve(item.id, "build")).build).toBe("running");
    expect(ctx.runner.of("dispatch").filter((c) => (c.args[0] as DispatchRequest).role === "build")).toHaveLength(1);
  });

  it("refuses to reopen something that was not rejected", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await expect(ctx.service.reopen(item.id, "build")).rejects.toMatchObject({ code: "pipeline-invalid", message: expect.stringContaining("was not rejected") });
    await ctx.service.reject(item.id, "build");
    await expect(ctx.service.reopen(item.id, "merge")).rejects.toMatchObject({ code: "pipeline-invalid" });
    await expect(ctx.service.reopen("w-00000000", "build")).rejects.toMatchObject({ code: "item-not-found" });
  });

  it("stops the item when a human rejects the plan", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    const view = await ctx.service.reject(item.id, "build", "wrong approach");
    expect(view.state.stopped).toBe(true);
    expect(view.state.stages.build).toMatchObject({ status: "failed", detail: "Rejected: wrong approach" });
    await ctx.service.handleRecords([dispatched(`${item.id}-build`), status(`${item.id}-build`, "working")]);
    expect(statuses(await ctx.service.get(item.id)).build).toBe("failed");
    expect(ctx.runner.of("dispatch").filter((c) => (c.args[0] as DispatchRequest).role === "build")).toHaveLength(0);
  });
});

describe("Gate, PR and CI, Merge", () => {
  async function building() {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    return { ...ctx, item, task: `${item.id}-build` };
  }

  it("runs a whole item to merged, acting on each hand-off exactly once", async () => {
    const { service, runner, item, task } = await building();

    await service.handleRecords([dispatched(task), status(task, "working", " setup"), status(task, "done", " built, tests pass")]);
    expect(statuses(await service.get(item.id))).toMatchObject({ build: "done", gate: "running" });
    expect(runner.of("steer").map((c) => c.args.slice(0, 2))).toEqual([[task, expect.stringContaining("Run /no-mistakes")]]);

    // The gate asks, the human answers through the factory.
    await service.handleRecords([status(task, "needs-decision", " ask-user findings=a", "nm-RUN-review")]);
    let view = await service.get(item.id);
    expect(view.state.stages.gate).toMatchObject({ status: "needs-human", gate_key: "nm-RUN-review" });
    await service.steer(item.id, "fix a, ignore b", { answersGate: true });
    expect(runner.of("steer").at(-1)?.args).toEqual([task, "fix a, ignore b", "nm-RUN-review"]);
    await service.handleRecords([status(task, "resolved", " done", "nm-RUN-review")]);
    expect(statuses(await service.get(item.id)).gate).toBe("running");

    // The worker hands off the PR, and the factory registers it once.
    await service.handleRecords([status(task, "done", ` PR ${PR} checks green`)]);
    expect(runner.of("prCheck")).toEqual([{ op: "prCheck", args: [task, PR] }]);
    await service.handleRecords([rec({ event: "task.pr_ready", task, pr: PR })]);
    view = await service.get(item.id);
    expect(statuses(view)).toMatchObject({ gate: "done", pr_ci: "done", merge: "awaiting-approval" });
    expect(view.state.pr).toBe(PR);

    // A human approves the merge.
    view = await service.approve(item.id, "merge");
    expect(runner.of("prMerge")).toEqual([{ op: "prMerge", args: [task, PR] }]);
    expect(statuses(view).merge).toBe("running");
    await service.handleRecords([rec({ event: "task.merged", task, via: "pr", pr: PR }), rec({ event: "task.cleaned_up", task })]);
    view = await service.get(item.id);
    expect(statuses(view)).toEqual({ brief: "done", plan: "done", build: "done", gate: "done", pr_ci: "done", merge: "done" });
    expect(view.state.current).toBeNull();
  });

  it("does not repeat side effects when the same records arrive again", async () => {
    const { service, runner, item, task } = await building();
    const records = [dispatched(task), status(task, "done", " built"), status(task, "done", ` PR ${PR} checks green`), rec({ event: "task.pr_ready", task, pr: PR })];
    await service.handleRecords(records);
    await service.handleRecords(records);
    await service.handleRecords(records);
    expect(runner.of("steer")).toHaveLength(1);
    expect(runner.of("prCheck")).toHaveLength(1);
    expect(statuses(await service.get(item.id)).merge).toBe("awaiting-approval");
  });

  it("flags the stage for a human when a side effect fails, instead of losing it", async () => {
    const { service, runner, item, task } = await building();
    runner.failing.add("steer");
    await service.handleRecords([dispatched(task), status(task, "done", " built")]);
    const view = await service.get(item.id);
    expect(view.state.stages.gate).toMatchObject({ status: "needs-human", detail: expect.stringContaining("Send it a message") });

    runner.failing.add("prCheck");
    await service.handleRecords([status(task, "done", ` PR ${PR} checks green`)]);
    expect((await service.get(item.id)).state.stages.pr_ci).toMatchObject({ status: "needs-human", detail: expect.stringContaining("register the PR") });
  });

  it("puts a failed merge back to waiting for approval and reports the failure", async () => {
    const { service, runner, item, task } = await building();
    await service.handleRecords([dispatched(task), status(task, "done", " built"), rec({ event: "task.pr_ready", task, pr: PR })]);
    runner.failing.add("prMerge");
    await expect(service.approve(item.id, "merge")).rejects.toMatchObject({ code: "mission-failed" });
    const view = await service.get(item.id);
    expect(view.state.stages.merge).toMatchObject({ status: "awaiting-approval", detail: "The merge failed. Approve to try again" });

    runner.failing.clear();
    await service.approve(item.id, "merge");
    expect(runner.of("prMerge")).toHaveLength(2);
  });

  it("a merge that was rejected can be reopened and then approved", async () => {
    const { service, runner, item, task } = await building();
    await service.handleRecords([dispatched(task), status(task, "done", " built"), rec({ event: "task.pr_ready", task, pr: PR })]);
    const rejected = await service.reject(item.id, "merge", "not before Friday");
    expect(rejected.state).toMatchObject({ stopped: true, rejected: "merge" });
    expect(runner.of("prMerge")).toHaveLength(0);

    await service.reopen(item.id, "merge");
    expect(statuses(await service.get(item.id)).merge).toBe("awaiting-approval");
    await service.approve(item.id, "merge");
    expect(runner.of("prMerge")).toEqual([{ op: "prMerge", args: [task, PR] }]);
  });

  it("notices a PR merged on GitHub without the factory", async () => {
    const { service, item, task } = await building();
    await service.handleRecords([dispatched(task), status(task, "done", " built"), rec({ event: "task.pr_ready", task, pr: PR })]);
    await service.handleRecords([rec({ event: "task.merged", task, via: "pr", pr: PR })]);
    expect(statuses(await service.get(item.id)).merge).toBe("done");
  });

  it("ignores records for tasks and items that are not ours", async () => {
    const { service, runner } = await setup();
    await service.handleRecords([dispatched("e3-stub"), status("e3-stub", "done"), dispatched("w-deadbeef-build"), status("w-deadbeef-plan", "done")]);
    expect(runner.calls).toEqual([]);
    expect(await service.list()).toEqual([]);
  });
});

describe("steering", () => {
  it("talks to the worker that is doing the current stage, and only when there is one", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await expect(ctx.service.steer(item.id, "hi")).rejects.toMatchObject({ code: "pipeline-invalid" });

    await ctx.service.start(item.id);
    await ctx.service.steer(item.id, "focus on the API");
    expect(ctx.runner.of("steer").at(-1)?.args).toEqual([`${item.id}-plan`, "focus on the API", undefined]);
    expect(await ctx.service.peek(item.id, 25)).toBe("pane output");
    expect(ctx.runner.of("peek").at(-1)?.args).toEqual([`${item.id}-plan`, 25]);
    await ctx.service.control(item.id, "interrupt");
    expect(ctx.runner.of("control").at(-1)?.args).toEqual([`${item.id}-plan`, "interrupt"]);

    await expect(ctx.service.steer(item.id, "x", { answersGate: true })).rejects.toMatchObject({ message: expect.stringContaining("No gate decision") });
  });

  it("gives the report of the worker that is doing the current stage, as it wrote it, and only when there is one", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await expect(ctx.service.report(item.id)).rejects.toMatchObject({ code: "pipeline-invalid" });
    expect(ctx.runner.of("readReport")).toEqual([]);

    await ctx.service.start(item.id);
    ctx.runner.report = "# What I found\n\nDecisions for the captain:\n1. On or off?";
    expect(await ctx.service.report(item.id)).toBe("# What I found\n\nDecisions for the captain:\n1. On or off?");
    expect(ctx.runner.of("readReport").at(-1)?.args).toEqual([`${item.id}-plan`]);

    ctx.runner.report = null;
    expect(await ctx.service.report(item.id)).toBeNull();
  });

  it("does not keep what the worker wrote in the item's facts when the report is read", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    ctx.runner.report = "SECRET-WORDS-FROM-THE-WORKER";
    await ctx.service.report(item.id);
    expect(JSON.stringify((await ctx.service.get(item.id)).events)).not.toContain("SECRET-WORDS");
  });
});

const DIALOG_RULE = "─".repeat(66);
const FOLDER_OPTIONS = ["No, exit", "Yes, add it"];

/** A worker's terminal stopped at a Claude Code dialog, with the highlight on one option. The folder is made up. */
function dialogPane(options: string[], selected: number): string {
  return [
    "$ export FM_TASK_ID=w-1234-plan",
    DIALOG_RULE,
    " Adding a new directory:",
    " /home/example/fm-home/state/operational-inbox",
    " Is this a directory you created or one you trust?",
    "",
    ...options.map((o, i) => (i === selected ? ` ❯ ${o}` : `   ${o}`)),
    "",
    " Enter to confirm · Esc to cancel",
  ].join("\n");
}

/** Makes the fake terminal behave like the dialog: Down and Up move the highlight, and Enter chooses and moves on. */
function actAsDialog(runner: FakeRunner, options: string[], selected: number) {
  const state = { selected, chosen: null as string | null };
  runner.pane = dialogPane(options, state.selected);
  runner.onKey = (key) => {
    if (key === "Down") state.selected = Math.min(options.length - 1, state.selected + 1);
    if (key === "Up") state.selected = Math.max(0, state.selected - 1);
    if (key === "Enter") {
      state.chosen = options[state.selected] ?? null;
      runner.pane = "⏺ Reading 1 file…";
    } else {
      runner.pane = dialogPane(options, state.selected);
    }
  };
  return state;
}

describe("a worker stopped at a dialog in its terminal", () => {
  async function running() {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    return { ...ctx, id: item.id, task: `${item.id}-plan` };
  }
  const keys = (ctx: { runner: FakeRunner }) => ctx.runner.of("pressKey").map((c) => c.args[1]);

  it("shows the dialog the worker is stopped at, read from the end of its terminal", async () => {
    const ctx = await running();
    actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    const { dialog } = await ctx.service.screen(ctx.id);
    expect(dialog?.options).toEqual([
      { label: "No, exit", selected: true },
      { label: "Yes, add it", selected: false },
    ]);
    expect(dialog?.text).toContain("Adding a new directory:");
    expect(ctx.runner.of("peek").at(-1)?.args).toEqual([ctx.task, 60]);
    expect(keys(ctx)).toEqual([]);
  });

  it("shows nothing when the worker is at its normal prompt, or when its window cannot be read", async () => {
    const ctx = await running();
    expect(await ctx.service.screen(ctx.id)).toEqual({ dialog: null });
    actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    ctx.runner.failing.add("peek");
    expect(await ctx.service.screen(ctx.id)).toEqual({ dialog: null });
  });

  it("does not hide a failure that is not the window being gone", async () => {
    const ctx = await running();
    ctx.runner.peek = async () => {
      throw new Error("the disk is full");
    };
    await expect(ctx.service.screen(ctx.id)).rejects.toThrow("the disk is full");
  });

  it("has nothing to show for an item with no worker yet, and does not keep the worker's words in the item's facts", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await expect(ctx.service.screen(item.id)).rejects.toMatchObject({ code: "pipeline-invalid" });

    await ctx.service.start(item.id);
    actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    const { dialog } = await ctx.service.screen(item.id);
    await ctx.service.answerScreen(item.id, dialog?.id ?? "", "Yes, add it");
    const facts = JSON.stringify((await ctx.service.get(item.id)).events);
    expect(facts).not.toContain("operational-inbox");
    expect(facts).not.toContain("Yes, add it");
  });

  it("moves the highlight down to the option that was chosen, and only then presses Enter", async () => {
    const ctx = await running();
    const screen = actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    const { dialog } = await ctx.service.screen(ctx.id);
    await ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add it");
    expect(keys(ctx)).toEqual(["Down", "Enter"]);
    expect(screen.chosen).toBe("Yes, add it");
    expect(ctx.runner.of("pressKey").every((c) => c.args[0] === ctx.task)).toBe(true);
  });

  it("looks at the screen after each key, so Enter comes only after the highlight was seen on the chosen option", async () => {
    const ctx = await running();
    actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    const { dialog } = await ctx.service.screen(ctx.id);
    ctx.runner.calls.length = 0;
    await ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add it");
    expect(ctx.runner.calls.map((c) => (c.op === "pressKey" ? `key ${c.args[1]}` : c.op)).filter((o) => o !== "readReport")).toEqual([
      "peek",
      "key Down",
      "peek",
      "key Enter",
    ]);
  });

  it("presses only Enter when the highlight is already on the chosen option", async () => {
    const ctx = await running();
    const screen = actAsDialog(ctx.runner, FOLDER_OPTIONS, 1);
    const { dialog } = await ctx.service.screen(ctx.id);
    await ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add it");
    expect(keys(ctx)).toEqual(["Enter"]);
    expect(screen.chosen).toBe("Yes, add it");
  });

  it("moves up, and over several options, when the chosen one is above the highlight", async () => {
    const ctx = await running();
    const options = ["Yes", "Yes, and do not ask again", "No, and say what to do instead"];
    const screen = actAsDialog(ctx.runner, options, 2);
    const { dialog } = await ctx.service.screen(ctx.id);
    await ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes");
    expect(keys(ctx)).toEqual(["Up", "Up", "Enter"]);
    expect(screen.chosen).toBe("Yes");
  });

  it("can choose the option the dialog opened on, such as saying no", async () => {
    const ctx = await running();
    const screen = actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    const { dialog } = await ctx.service.screen(ctx.id);
    await ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "No, exit");
    expect(keys(ctx)).toEqual(["Enter"]);
    expect(screen.chosen).toBe("No, exit");
  });

  it("records that an answer was given, in the factory's words, and tells listeners", async () => {
    const ctx = await running();
    actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    const { dialog } = await ctx.service.screen(ctx.id);
    const before = ctx.published.length;
    await ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add it");
    const notes = (await ctx.service.get(ctx.id)).events.filter((e) => e.type === "note");
    expect(notes.at(-1)).toMatchObject({ text: "Answered a question the worker had stopped at in its terminal" });
    expect(ctx.published.length).toBeGreaterThan(before);
  });

  it("presses nothing when the screen is not the one that was shown", async () => {
    const ctx = await running();
    actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    const { dialog } = await ctx.service.screen(ctx.id);

    // The worker moved on to a different dialog.
    ctx.runner.pane = dialogPane(["Allow", "Deny"], 0);
    await expect(ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add it")).rejects.toMatchObject({ code: "pipeline-invalid" });
    await expect(ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Allow")).rejects.toMatchObject({ code: "pipeline-invalid" });

    // The worker is no longer at any dialog.
    ctx.runner.pane = "⏺ Reading 1 file…";
    await expect(ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add it")).rejects.toMatchObject({
      message: expect.stringContaining("screen has changed"),
    });
    expect(keys(ctx)).toEqual([]);
  });

  it("presses nothing for an option that is not on the screen, even when the dialog is the one that was shown", async () => {
    const ctx = await running();
    actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    const { dialog } = await ctx.service.screen(ctx.id);
    await expect(ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add everything")).rejects.toMatchObject({ code: "pipeline-invalid" });
    await expect(ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "yes, add it")).rejects.toMatchObject({ code: "pipeline-invalid" });
    expect(keys(ctx)).toEqual([]);
  });

  it("does not press Enter when the highlight does not move, so it can never choose the option it was on", async () => {
    const ctx = await running();
    actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    ctx.runner.onKey = () => undefined; // the screen ignores the key
    const { dialog } = await ctx.service.screen(ctx.id);
    await expect(ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add it")).rejects.toMatchObject({
      code: "pipeline-invalid",
      message: expect.stringContaining("did not move"),
    });
    expect(keys(ctx)).toEqual(["Down"]);
  });

  it("does not press Enter when the highlight lands somewhere other than the next option", async () => {
    const ctx = await running();
    const options = ["One", "Two", "Three"];
    actAsDialog(ctx.runner, options, 0);
    ctx.runner.onKey = () => {
      ctx.runner.pane = dialogPane(options, 2); // jumps two places
    };
    const { dialog } = await ctx.service.screen(ctx.id);
    await expect(ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Two")).rejects.toMatchObject({ message: expect.stringContaining("did not move") });
    expect(keys(ctx)).toEqual(["Down"]);
  });

  it("does not press Enter when another dialog has taken the place of the one being moved, even with its highlight where it was expected", async () => {
    const ctx = await running();
    actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    ctx.runner.onKey = () => {
      ctx.runner.pane = dialogPane(["Deny", "Allow"], 1); // a different question, highlighted on its second option
    };
    const { dialog } = await ctx.service.screen(ctx.id);
    await expect(ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add it")).rejects.toMatchObject({ code: "pipeline-invalid" });
    expect(keys(ctx)).toEqual(["Down"]);
  });

  it("waits for a slow redraw: the highlight is looked for a few times before giving up", async () => {
    const ctx = await running();
    const screen = actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    const { dialog } = await ctx.service.screen(ctx.id);
    const onKey = ctx.runner.onKey;
    let redraws = 0;
    ctx.runner.onKey = (key) => {
      onKey?.(key);
      if (key === "Down") ctx.runner.pane = dialogPane(FOLDER_OPTIONS, 0); // still shows the old highlight for now
    };
    const realPeek = ctx.runner.peek.bind(ctx.runner);
    ctx.runner.peek = async (task: string, lines?: number) => {
      if (screen.selected === 1 && redraws++ === 3) ctx.runner.pane = dialogPane(FOLDER_OPTIONS, 1); // and then redraws
      return realPeek(task, lines);
    };
    await ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add it");
    expect(keys(ctx)).toEqual(["Down", "Enter"]);
  });

  it("gives up after a bounded number of looks", async () => {
    const ctx = await running();
    actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    ctx.runner.onKey = () => undefined;
    const { dialog } = await ctx.service.screen(ctx.id);
    ctx.runner.calls.length = 0;
    await expect(ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add it")).rejects.toMatchObject({ code: "pipeline-invalid" });
    expect(ctx.runner.of("peek").length).toBe(1 + 8);
  });

  it("presses Enter once when two answers are sent at the same moment", async () => {
    const ctx = await running();
    const screen = actAsDialog(ctx.runner, FOLDER_OPTIONS, 0);
    const { dialog } = await ctx.service.screen(ctx.id);
    const results = await Promise.allSettled([
      ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add it"),
      ctx.service.answerScreen(ctx.id, dialog?.id ?? "", "Yes, add it"),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(keys(ctx).filter((k) => k === "Enter")).toHaveLength(1);
    expect(screen.chosen).toBe("Yes, add it");
  });
});

describe("the Lavish page a worker has open", () => {
  it("gives the page the current worker has open, and nothing when it has none", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await expect(ctx.service.board(item.id)).rejects.toMatchObject({ code: "pipeline-invalid" }); // no worker yet
    expect(ctx.runner.of("board")).toEqual([]);

    await ctx.service.start(item.id);
    expect(await ctx.service.board(item.id)).toEqual({ board: null });
    ctx.runner.boardOpen = { url: "http://127.0.0.1:4387/session/0bd6e5b739cdc365", page: "plan.html" };
    expect(await ctx.service.board(item.id)).toEqual({ board: { url: "http://127.0.0.1:4387/session/0bd6e5b739cdc365", page: "plan.html" } });
    expect(ctx.runner.of("board").at(-1)?.args).toEqual([`${item.id}-plan`]);
  });

  it("does not keep the address in the item's facts", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    ctx.runner.boardOpen = { url: "http://127.0.0.1:4387/session/0bd6e5b739cdc365", page: "plan.html" };
    await ctx.service.board(item.id);
    expect(JSON.stringify((await ctx.service.get(item.id)).events)).not.toContain("127.0.0.1");
  });
});

describe("a worker's question closed outside the factory", () => {
  async function asking() {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    const task = `${item.id}-plan`;
    await ctx.service.handleRecords([status(task, "needs-decision", " which colour?", "q1")]);
    return { ...ctx, id: item.id, task };
  }
  const notes = async (ctx: { service: PipelineService; id: string }) =>
    (await ctx.service.get(ctx.id)).events.filter((e) => e.type === "note").map((e) => (e as { text: string }).text);

  it("is noted in the item's log when the question was closed and the factory sent nothing", async () => {
    const ctx = await asking();
    await ctx.service.handleRecords([status(ctx.task, "resolved", " answered: Blue.", "q1")]);
    expect(statuses(await ctx.service.get(ctx.id)).plan).toBe("running");
    expect(await notes(ctx)).toContain(OUTSIDE_ANSWER_NOTE);
  });

  it("is not noted when the factory sent the answer, and the factory's own message is in the log", async () => {
    const ctx = await asking();
    await ctx.service.steer(ctx.id, "Blue.");
    await ctx.service.handleRecords([status(ctx.task, "resolved", " answered: Blue.", "q1")]);
    const all = await notes(ctx);
    expect(all).toContain(MESSAGE_NOTE);
    expect(all).not.toContain(OUTSIDE_ANSWER_NOTE);
  });

  it("is not noted when a decision was sent to the review gate, whichever note the gate wrote", async () => {
    const ctx = await asking();
    await ctx.service.steer(ctx.id, "Blue.", { note: "Gate decision sent: fix 1, decline 0" });
    await ctx.service.handleRecords([status(ctx.task, "resolved", " answered", "q1")]);
    expect(await notes(ctx)).not.toContain(OUTSIDE_ANSWER_NOTE);
  });

  it("is not noted when nothing was waiting, even though the record starts the scout", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await ctx.service.handleRecords([status(`${item.id}-plan`, "resolved", " nothing was waiting")]);
    expect(statuses(await ctx.service.get(item.id)).plan).toBe("running"); // the record did change the item
    expect((await notes({ service: ctx.service, id: item.id })).filter((n) => n === OUTSIDE_ANSWER_NOTE)).toEqual([]);
  });

  it("is not noted when the record changes nothing, as when another worker's question is the one that is waiting", async () => {
    const ctx = await asking();
    await ctx.service.handleRecords([status(`${ctx.id}-build`, "resolved", " not this question", "q9")]);
    expect(statuses(await ctx.service.get(ctx.id)).plan).toBe("needs-human");
    expect(await notes(ctx)).not.toContain(OUTSIDE_ANSWER_NOTE);
  });

  it("is only noted when the line closes the question: a worker that simply goes on is not an answer from outside", async () => {
    const ctx = await asking();
    await ctx.service.handleRecords([status(ctx.task, "working", " carrying on")]);
    expect(statuses(await ctx.service.get(ctx.id)).plan).toBe("running");
    expect(await notes(ctx)).not.toContain(OUTSIDE_ANSWER_NOTE);
  });

  it("is still noted when the factory did something else in between, because only an answer counts", async () => {
    const ctx = await asking();
    await ctx.service.note(ctx.id, "Answered a question the worker had stopped at in its terminal");
    await ctx.service.handleRecords([status(ctx.task, "resolved", " answered", "q1")]);
    expect(await notes(ctx)).toContain(OUTSIDE_ANSWER_NOTE);
  });

  it("counts an answer sent to the review gate without a note of its own as the factory's, and says what it was", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    const build = `${item.id}-build`;
    await ctx.service.handleRecords([status(build, "needs-decision", " review findings", "nm-01M8926RWTKKZYSHX4XNC4BHDD-review")]);
    expect(statuses(await ctx.service.get(item.id)).gate).toBe("needs-human");
    await ctx.service.steer(item.id, "run the exact command", { answersGate: true });
    await ctx.service.handleRecords([status(build, "resolved", " decided", "nm-01M8926RWTKKZYSHX4XNC4BHDD-review")]);
    const all = (await ctx.service.get(item.id)).events.filter((e) => e.type === "note").map((e) => (e as { text: string }).text);
    expect(all).toContain(GATE_ANSWER_NOTE);
    expect(all).not.toContain(OUTSIDE_ANSWER_NOTE);
  });

  it("is only noted once, even when the same record is replayed, and not when nothing was waiting", async () => {
    const ctx = await asking();
    const resolved = status(ctx.task, "resolved", " answered", "q1");
    await ctx.service.handleRecords([resolved, resolved]);
    await ctx.service.handleRecords([resolved]);
    expect((await notes(ctx)).filter((n) => n === OUTSIDE_ANSWER_NOTE)).toHaveLength(1);

    const idle = await setup();
    const { item } = await idle.service.create(NEW);
    await idle.service.start(item.id);
    await idle.service.handleRecords([status(`${item.id}-plan`, "resolved", " nothing was waiting")]);
    expect((await notes({ service: idle.service, id: item.id })).filter((n) => n === OUTSIDE_ANSWER_NOTE)).toEqual([]);
  });

  it("counts an answer only if it came after the latest time the worker asked, so a second question is judged on its own", async () => {
    const ctx = await asking();
    await ctx.service.steer(ctx.id, "Blue.");
    await ctx.service.handleRecords([status(ctx.task, "resolved", " answered", "q1")]);
    await ctx.service.handleRecords([status(ctx.task, "needs-decision", " and which size?", "q2")]);
    expect(statuses(await ctx.service.get(ctx.id)).plan).toBe("needs-human");
    await ctx.service.handleRecords([status(ctx.task, "resolved", " answered: Large.", "q2")]);
    expect((await notes(ctx)).filter((n) => n === OUTSIDE_ANSWER_NOTE)).toHaveLength(1);
  });

  it("does not take the closing of a question for an answer that is not there, when a first mate's own state line arrives instead", async () => {
    const ctx = await asking();
    await ctx.service.handleRecords([status(ctx.task, "captain-held", " held", "q1")]);
    expect(statuses(await ctx.service.get(ctx.id)).plan).toBe("needs-human");
    expect(await notes(ctx)).not.toContain(OUTSIDE_ANSWER_NOTE);
  });

  it("is not noted when the ledger line arrives while the factory is still sending the answer", async () => {
    const ctx = await asking();
    let release: () => void = () => undefined;
    const original = ctx.runner.steer.bind(ctx.runner);
    ctx.runner.steer = async (task: string, text: string, opts?: { resolveKey?: string }) => {
      await original(task, text, opts);
      await new Promise<void>((r) => (release = r)); // the script has written its line and has not returned yet
    };
    const sending = ctx.service.steer(ctx.id, "Blue.");
    await new Promise((r) => setTimeout(r, 20));
    const handling = ctx.service.handleRecords([status(ctx.task, "resolved", " answered: Blue.", "q1")]);
    await new Promise((r) => setTimeout(r, 20));
    release();
    await Promise.all([sending, handling]);
    const all = await notes(ctx);
    expect(all).toContain(MESSAGE_NOTE);
    expect(all).not.toContain(OUTSIDE_ANSWER_NOTE);
    expect(statuses(await ctx.service.get(ctx.id)).plan).toBe("running");
  });

  it("keeps the worker's words out of the log", async () => {
    const ctx = await asking();
    await ctx.service.handleRecords([status(ctx.task, "resolved", " answered: SECRET-WORDS", "q1")]);
    expect(JSON.stringify((await ctx.service.get(ctx.id)).events)).not.toContain("SECRET-WORDS");
  });

  it("does not send a note for a message that could not be sent", async () => {
    const ctx = await asking();
    ctx.runner.failing.add("steer");
    await expect(ctx.service.steer(ctx.id, "Blue.")).rejects.toMatchObject({ code: "mission-failed" });
    expect(await notes(ctx)).not.toContain(MESSAGE_NOTE);
  });
});

describe("starting the plan over", () => {
  async function planning() {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    return { ...ctx, id: item.id, task: `${item.id}-plan` };
  }
  const dispatches = (ctx: { runner: FakeRunner }) => ctx.runner.of("dispatch").map((c) => (c.args[0] as DispatchRequest).task);

  it("stops the scout and starts a new one on the same task, with a fresh brief, and says so in the item's log", async () => {
    const ctx = await planning();
    const before = ctx.published.length;
    const view = await ctx.service.restartPlan(ctx.id);
    expect(ctx.runner.of("retire").map((c) => c.args)).toEqual([[ctx.task]]);
    expect(dispatches(ctx)).toEqual([ctx.task, ctx.task]);
    expect(view.state.stages.plan).toMatchObject({ status: "running", task: ctx.task, detail: "Scout is writing the plan" });
    expect(view.events.filter((e) => e.type === "note").at(-1)).toMatchObject({ text: "Started the plan over: the old scout was stopped and a new one started" });
    expect(ctx.published.length).toBeGreaterThan(before);
    // The old scout is stopped before the new one is started.
    const order = ctx.runner.calls.map((c) => c.op).filter((o) => o === "retire" || o === "dispatch");
    expect(order).toEqual(["dispatch", "retire", "dispatch"]);
  });

  it("writes the brief again, so a tool that was missing the first time is noticed the second", async () => {
    const ctx = await planning();
    const first = await readFile(path.join(ctx.home.root, "projects", "acme-web", "items", ctx.id, "brief.md"), "utf8");
    await writeFile(path.join(ctx.home.root, "projects", "acme-web", "items", ctx.id, "brief.md"), "STALE");
    await ctx.service.restartPlan(ctx.id);
    const second = await readFile(path.join(ctx.home.root, "projects", "acme-web", "items", ctx.id, "brief.md"), "utf8");
    expect(second).toBe(first);
  });

  it("starts over a scout that is waiting for a decision, and it is running again", async () => {
    const ctx = await planning();
    await ctx.service.handleRecords([status(ctx.task, "needs-decision", " three decisions for the captain")]);
    expect(statuses(await ctx.service.get(ctx.id)).plan).toBe("needs-human");
    const view = await ctx.service.restartPlan(ctx.id);
    expect(view.state.stages.plan).toMatchObject({ status: "running", detail: "Scout is writing the plan" });
    expect(ctx.runner.of("retire")).toHaveLength(1);
  });

  it("can be done again to the new scout", async () => {
    const ctx = await planning();
    await ctx.service.restartPlan(ctx.id);
    await ctx.service.restartPlan(ctx.id);
    expect(ctx.runner.of("retire")).toHaveLength(2);
    expect(dispatches(ctx)).toHaveLength(3);
  });

  it("does nothing to a plan that has not started, or one that is done", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await expect(ctx.service.restartPlan(item.id)).rejects.toMatchObject({ code: "pipeline-invalid", message: expect.stringContaining("pending") });

    await ctx.service.start(item.id);
    await ctx.service.handleRecords([status(`${item.id}-plan`, "done", " plan written")]);
    await expect(ctx.service.restartPlan(item.id)).rejects.toMatchObject({ code: "pipeline-invalid" });
    expect(ctx.runner.of("retire")).toEqual([]);
    expect(dispatches(ctx)).toHaveLength(1);
  });

  it("does nothing to a plan that failed, which is started with Start plan", async () => {
    const ctx = await planning();
    await ctx.service.handleRecords([status(ctx.task, "failed", " it broke")]);
    await expect(ctx.service.restartPlan(ctx.id)).rejects.toMatchObject({ code: "pipeline-invalid", message: expect.stringContaining("failed") });
    expect(ctx.runner.of("retire")).toEqual([]);
  });

  it("does nothing when a build is under way, which is the worker that changes code", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    await expect(ctx.service.restartPlan(item.id)).rejects.toMatchObject({ code: "pipeline-invalid" });
    expect(ctx.runner.of("retire")).toEqual([]);
  });

  it("leaves the old scout alone when a new one could not be started", async () => {
    const ctx = await planning();
    ctx.runner.checks = [{ id: "tmux", ok: false, required: true, detail: "tmux not found" }];
    await expect(ctx.service.restartPlan(ctx.id)).rejects.toMatchObject({ code: "missions-unavailable", message: expect.stringContaining("tmux not found") });
    expect(ctx.runner.of("retire")).toEqual([]);
    expect(statuses(await ctx.service.get(ctx.id)).plan).toBe("running");

    // A check that is not required does not stop it.
    ctx.runner.checks = [{ id: "jq", ok: false, required: false, detail: "jq not found" }];
    await expect(ctx.service.restartPlan(ctx.id)).resolves.toBeDefined();
  });

  it("leaves the plan as it was when the old scout cannot be stopped", async () => {
    const ctx = await planning();
    ctx.runner.failing.add("retire");
    await expect(ctx.service.restartPlan(ctx.id)).rejects.toMatchObject({ code: "mission-failed" });
    expect(statuses(await ctx.service.get(ctx.id)).plan).toBe("running");
    expect(dispatches(ctx)).toHaveLength(1);
  });

  it("says the plan is not running when the old scout was stopped and the new one would not start, and Start plan goes on from there", async () => {
    const ctx = await planning();
    ctx.runner.dispatchError = new FactoryError("mission-failed", "no free slot");
    await expect(ctx.service.restartPlan(ctx.id)).rejects.toMatchObject({ code: "mission-failed" });
    const failed = (await ctx.service.get(ctx.id)).state.stages.plan;
    expect(failed.status).toBe("failed");
    expect(failed.detail).toContain("Start the plan again");

    ctx.runner.dispatchError = null;
    const view = await ctx.service.start(ctx.id);
    expect(view.state.stages.plan.status).toBe("running");
  });

  it("does not keep anything of what the old scout wrote in the item's facts", async () => {
    const ctx = await planning();
    ctx.runner.report = "SECRET-WORDS-FROM-THE-OLD-SCOUT";
    await ctx.service.restartPlan(ctx.id);
    expect(JSON.stringify((await ctx.service.get(ctx.id)).events)).not.toContain("SECRET-WORDS");
    expect(ctx.runner.of("readReport")).toEqual([]);
  });

  it("does not run two restarts at once", async () => {
    const ctx = await planning();
    const results = await Promise.allSettled([ctx.service.restartPlan(ctx.id), ctx.service.restartPlan(ctx.id)]);
    // Both are allowed one after the other, because the plan is running both times. Each stops one scout and starts one.
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const order = ctx.runner.calls.map((c) => c.op).filter((o) => o === "retire" || o === "dispatch");
    expect(order).toEqual(["dispatch", "retire", "dispatch", "retire", "dispatch"]);
  });

  it("says so for an item that does not exist", async () => {
    const ctx = await setup();
    await expect(ctx.service.restartPlan("w-00000000")).rejects.toMatchObject({ code: "item-not-found" });
  });
});

describe("tidying up finished workers", () => {
  const NOTE_SCOUT = "Asked the first mate to tear down the finished scout";
  const NOTE_WORKER = "Asked the first mate to tear down the merged worker";
  const notes = async (ctx: Awaited<ReturnType<typeof setup>>, id: string) =>
    (await readStageEvents(ctx.home, (await ctx.service.get(id)).item)).flatMap((e) => (e.type === "note" ? [e.text] : []));

  async function toMerged(ctx: Awaited<ReturnType<typeof setup>>) {
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    const task = `${item.id}-build`;
    await ctx.service.handleRecords([dispatched(task), status(task, "done", ` PR ${PR} checks green`), rec({ event: "task.pr_ready", task, pr: PR })]);
    return { item, task };
  }

  it("asks for the scout to be torn down once its plan is saved in the item, and says so in the item's log", async () => {
    const ctx = await setup({ housekeeping: true });
    const { item } = await ctx.service.create(NEW);
    ctx.housekeeping.readPlan = async () => (await ctx.service.get(item.id)).plan;
    await ctx.service.start(item.id);
    await ctx.service.handleRecords([status(`${item.id}-plan`, "done", " plan written")]);
    expect(ctx.housekeeping.calls).toEqual([[`${item.id}-plan`, "plan-saved"]]);
    expect(ctx.housekeeping.planAtCall).toEqual([ctx.runner.report]);
    expect(await notes(ctx, item.id)).toContain(NOTE_SCOUT);
  });

  it("asks for nothing when the scout wrote no report, because its checkout is then the only record of the work", async () => {
    const ctx = await setup({ housekeeping: true });
    ctx.runner.report = null;
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    await ctx.service.handleRecords([status(`${item.id}-plan`, "done", " plan written")]);
    expect(ctx.housekeeping.calls).toEqual([]);
  });

  it("says nothing in the log when there is no first mate to ask, or the note was left before", async () => {
    for (const outcome of ["off", "already"] as const) {
      const ctx = await setup({ housekeeping: true });
      ctx.housekeeping.outcome = outcome;
      const { item } = await ctx.service.create(NEW);
      await ctx.service.start(item.id);
      await ctx.service.handleRecords([status(`${item.id}-plan`, "done", " plan written")]);
      expect(ctx.housekeeping.calls, outcome).toHaveLength(1);
      expect((await notes(ctx, item.id)).filter((n) => n.startsWith("Asked the first mate")), outcome).toEqual([]);
    }
  });

  it("works as before when the factory supervises and nothing is given to ask", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    expect(statuses(await ctx.service.get(item.id))).toMatchObject({ plan: "done", build: "awaiting-approval" });
    expect((await notes(ctx, item.id)).filter((n) => /first mate/.test(n))).toEqual([]);
  });

  it("tells the log when the first mate could not be asked, and holds nothing up", async () => {
    const ctx = await setup({ housekeeping: true });
    ctx.housekeeping.error = new Error("fm-inbox.sh failed: /Users/someone/secret");
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    await ctx.service.handleRecords([status(`${item.id}-plan`, "done", " plan written")]);
    const view = await ctx.service.get(item.id);
    expect(statuses(view)).toMatchObject({ plan: "done", build: "awaiting-approval" });
    expect(Object.values(view.state.stages).some((s) => s.status === "needs-human")).toBe(false);
    expect(view.plan).toBe(ctx.runner.report);
    const log = await notes(ctx, item.id);
    expect(log).toContain("Could not ask the first mate to tear down the finished scout. It stays until it is torn down");
    expect(JSON.stringify(log)).not.toContain("/Users/someone");
  });

  it("asks for the build worker to be torn down when its PR is merged, whoever merged it, and only once", async () => {
    const ctx = await setup({ housekeeping: true });
    const { item, task } = await toMerged(ctx);
    expect(ctx.housekeeping.calls.filter(([, r]) => r === "merged"), "not before the merge").toEqual([]);
    await ctx.service.approve(item.id, "merge");
    const merged = rec({ event: "task.merged", task, via: "pr", pr: PR });
    await ctx.service.handleRecords([merged]);
    await ctx.service.handleRecords([merged]);
    expect(ctx.housekeeping.calls.filter(([, r]) => r === "merged")).toEqual([[task, "merged"]]);
    expect((await notes(ctx, item.id)).filter((n) => n === NOTE_WORKER)).toHaveLength(1);

    const outside = await setup({ housekeeping: true });
    const second = await toMerged(outside);
    await outside.service.handleRecords([rec({ event: "task.merged", task: second.task, via: "pr", pr: PR })]);
    expect(outside.housekeeping.calls.filter(([, r]) => r === "merged")).toEqual([[second.task, "merged"]]);
  });

  describe("on a later look at what is still there", () => {
    it("asks again for a scout whose plan is saved, when the first ask never reached a first mate", async () => {
      const ctx = await setup({ housekeeping: true });
      ctx.housekeeping.outcome = "off";
      const { item } = await ctx.service.create(NEW);
      await ctx.service.start(item.id);
      const task = `${item.id}-plan`;
      await ctx.service.handleRecords([status(task, "done", " plan written")]);
      ctx.housekeeping.outcome = "asked";
      ctx.runner.snapshotRows = [{ id: task, kind: "scout" }];
      await ctx.service.reconcile();
      expect(ctx.housekeeping.calls).toEqual([[task, "plan-saved"], [task, "plan-saved"]]);
      expect(await notes(ctx, item.id)).toContain(NOTE_SCOUT);
    });

    it("asks for a merged build worker that is still there, and for nothing that has not finished", async () => {
      const ctx = await setup({ housekeeping: true });
      const { item, task } = await toMerged(ctx);
      ctx.runner.snapshotRows = [{ id: task, kind: "ship" }];
      await ctx.service.reconcile();
      expect(ctx.housekeeping.calls.filter(([t]) => t === task), "the PR is not merged yet").toEqual([]);

      await ctx.service.approve(item.id, "merge");
      ctx.housekeeping.calls.length = 0;
      await ctx.service.reconcile(); // merged by the approval, and the merged record was lost
      expect(ctx.housekeeping.calls).toEqual([]);
      await ctx.service.handleRecords([rec({ event: "task.merged", task, via: "pr", pr: PR })]);
      ctx.housekeeping.calls.length = 0;
      await ctx.service.reconcile();
      expect(ctx.housekeeping.calls).toEqual([[task, "merged"]]);
    });

    it("never names a scout that is still working, even when a plan file is already in the item", async () => {
      const ctx = await setup({ housekeeping: true });
      const { item } = await ctx.service.create(NEW);
      await ctx.service.start(item.id);
      await writeFile(ctx.home.resolve("projects", "acme-web", "items", item.id, "plan.md"), "# A plan that is not the scout's last word\n");
      ctx.runner.snapshotRows = [{ id: `${item.id}-plan`, kind: "scout" }];
      await ctx.service.reconcile();
      expect(ctx.housekeeping.calls).toEqual([]);
    });

    it("asks for no scout whose plan is not done or not saved, and nothing that is gone or not the factory's", async () => {
      const ctx = await setup({ housekeeping: true });
      const running = (await ctx.service.create(NEW)).item;
      await ctx.service.start(running.id);
      const unsaved = (await ctx.service.create(NEW)).item;
      await ctx.service.start(unsaved.id);
      ctx.runner.report = null;
      await ctx.service.handleRecords([status(`${unsaved.id}-plan`, "done", " plan written")]);
      const done = (await ctx.service.create(NEW)).item;
      await ctx.service.start(done.id);
      ctx.runner.report = "# A plan";
      await ctx.service.handleRecords([status(`${done.id}-plan`, "done", " plan written")]);
      ctx.housekeeping.calls.length = 0;
      ctx.housekeeping.outcome = "already";
      ctx.runner.snapshotRows = [
        { id: `${running.id}-plan`, kind: "scout" },
        { id: `${unsaved.id}-plan`, kind: "scout" },
        { id: "w-00000000-plan", kind: "scout" },
        { id: "e3-stub", kind: "ship" },
      ];
      await ctx.service.reconcile();
      expect(ctx.housekeeping.calls).toEqual([]);
      ctx.runner.snapshotRows = [{ id: `${done.id}-plan`, kind: "scout" }];
      await ctx.service.reconcile();
      expect(ctx.housekeeping.calls).toEqual([[`${done.id}-plan`, "plan-saved"]]);
    });
  });
});

describe("asks", () => {
  const QUESTION = "should I use sqlite or postgres?";

  it("shows the question on the item view only while a stage waits, and never stores it", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    const task = `${item.id}-build`;
    expect((await ctx.service.get(item.id)).ask).toBeNull();

    await ctx.service.handleRecords([status(task, "needs-decision", ` ${QUESTION}`, "q-9")]);
    const view = await ctx.service.get(item.id);
    expect(view.ask).toMatchObject({ kind: "question", text: QUESTION });
    expect(JSON.stringify(view.events)).not.toContain(QUESTION);
    expect(JSON.stringify(await ctx.service.list())).not.toContain(QUESTION);
    expect((await ctx.service.list())[0]?.attention).toMatchObject({ level: "action", kind: "answer", stage: "build" });
    expect(JSON.stringify(ctx.published)).not.toContain(QUESTION);
    expect(JSON.stringify(await readStageEvents(ctx.home, item))).not.toContain(QUESTION);

    await ctx.service.handleRecords([status(task, "resolved", " ok", "q-9")]);
    expect((await ctx.service.get(item.id)).ask).toBeNull();
  });

  it("answers the question with the ledger key and wraps the text", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    const task = `${item.id}-build`;
    await expect(ctx.service.steer(item.id, "sqlite", { answersAsk: true })).rejects.toMatchObject({ code: "pipeline-invalid" });

    await ctx.service.handleRecords([status(task, "needs-decision", ` ${QUESTION}`, "q-9")]);
    await ctx.service.steer(item.id, "sqlite", { answersAsk: true });
    expect(ctx.runner.of("steer").at(-1)?.args).toEqual([task, "Answer from the captain to your question: sqlite", "q-9"]);
    await expect(ctx.service.steer(item.id, "x", { answersAsk: true, answersGate: true })).rejects.toMatchObject({ code: "pipeline-invalid" });
  });

  it("clears the ask once answered, so a keyless ask cannot be answered twice", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    const task = `${item.id}-build`;
    await ctx.service.handleRecords([status(task, "blocked", ` ${QUESTION}`)]);
    expect((await ctx.service.get(item.id)).ask).not.toBeNull();

    await ctx.service.steer(item.id, "sqlite", { answersAsk: true });
    expect((await ctx.service.get(item.id)).ask).toBeNull();
    await expect(ctx.service.steer(item.id, "sqlite", { answersAsk: true })).rejects.toMatchObject({ code: "pipeline-invalid" });
    expect(ctx.runner.of("steer").filter((c) => String(c.args[1]).startsWith("Answer from the captain"))).toHaveLength(1);

    ctx.runner.snapshotRows = [{ id: task, kind: "ship", paths: { status_log: { last_event: { state: "blocked", note: QUESTION } } } } as never];
    await ctx.service.reconcile();
    expect((await ctx.service.get(item.id)).ask).toBeNull();

    await ctx.service.handleRecords([status(task, "resolved", " ok")]);
    await ctx.service.handleRecords([status(task, "blocked", ` ${QUESTION}`)]);
    expect((await ctx.service.get(item.id)).ask).not.toBeNull();
  });

  it("is rebuilt from the snapshot after a restart, and a replay keeps the original key", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    const task = `${item.id}-build`;
    await ctx.service.handleRecords([status(task, "needs-decision", ` ${QUESTION}`, "q-9")]);
    ctx.runner.snapshotRows = [{ id: task, kind: "ship", paths: { status_log: { last_event: { state: "needs-decision", note: QUESTION } } } } as never];

    await ctx.service.reconcile();
    await ctx.service.steer(item.id, "sqlite", { answersAsk: true });
    expect(ctx.runner.of("steer").at(-1)?.args[2]).toBe("q-9");

    const restarted = new PipelineService({ home: ctx.home, runner: ctx.runner, globalSkillsDir: path.join(ctx.base, "skills") });
    expect((await restarted.get(item.id)).ask).toBeNull();
    await restarted.reconcile();
    expect((await restarted.get(item.id)).ask).toMatchObject({ kind: "question", text: QUESTION });
  });
});

describe("reconcile", () => {
  it("heals records the ledger dropped, from the snapshot", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    const task = `${item.id}-build`;
    // The ledger delivered nothing, but the snapshot knows the worker is done and has a PR.
    ctx.runner.snapshotRows = [
      { id: task, kind: "ship", paths: { status_log: { last_event: { state: "done", note: `PR ${PR} checks green` } } }, pr: { url: PR } },
      { id: "e3-stub", kind: "ship" },
    ];
    expect(await ctx.service.reconcile()).toEqual({ tasks: 2 });
    const view = await ctx.service.get(item.id);
    expect(statuses(view)).toMatchObject({ build: "done", gate: "done", pr_ci: "done", merge: "awaiting-approval" });
    expect(view.state.pr).toBe(PR);
    expect(ctx.runner.of("prCheck").length).toBeLessThanOrEqual(1);

    // And a second pass changes nothing.
    const before = JSON.stringify(view.events);
    await ctx.service.reconcile();
    expect(JSON.stringify((await ctx.service.get(item.id)).events)).toBe(before);
  });
});

describe("deleting an item", () => {
  const folder = (ctx: { home: FactoryHome }, id: string) => path.join(ctx.home.root, "projects", "acme-web", "items", id);
  const exists = (p: string) => stat(p).then(() => true, () => false);

  it("removes an item that never started without asking the fleet to stop anything, and keeps its folder aside", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await ctx.service.get(item.id);
    await ctx.service.remove(item.id);
    expect(ctx.runner.of("retire")).toEqual([]);
    expect(await exists(folder(ctx, item.id))).toBe(false);
    expect(await readdir(path.join(ctx.home.root, ".local", "deleted-items"))).toEqual([expect.stringMatching(new RegExp(`^${item.id}-`))]);
    expect(await ctx.service.list()).toEqual([]);
    await expect(ctx.service.get(item.id)).rejects.toMatchObject({ code: "item-not-found" });
    expect(ctx.published.at(-1)).toEqual({ type: "item.deleted", data: { id: item.id, project: "acme-web" } });
    await expect(ctx.service.remove(item.id)).rejects.toMatchObject({ code: "item-not-found" });
  });

  it("stops a running scout before the folder goes", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    ctx.runner.snapshotRows = [{ id: `${item.id}-plan`, kind: "scout" }];
    ctx.runner.onRetire = async () => expect(await exists(folder(ctx, item.id))).toBe(true);
    await ctx.service.remove(item.id);
    expect(ctx.runner.of("retire").map((c) => c.args)).toEqual([[`${item.id}-plan`]]);
    expect(await exists(folder(ctx, item.id))).toBe(false);
  });

  it("stops only the tasks the fleet lists", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    ctx.runner.snapshotRows = [{ id: `${item.id}-build`, kind: "ship" }];
    await ctx.service.remove(item.id);
    expect(ctx.runner.of("retire").map((c) => c.args[0])).toEqual([`${item.id}-build`]);
  });

  it("keeps the item, its log and its listing when a worker cannot be stopped", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    ctx.runner.snapshotRows = [{ id: `${item.id}-plan`, kind: "scout" }];
    ctx.runner.failing.add("retire");
    const before = ctx.published.length;
    await expect(ctx.service.remove(item.id)).rejects.toMatchObject({ code: "mission-failed" });
    expect(await exists(folder(ctx, item.id))).toBe(true);
    expect((await ctx.service.get(item.id)).state.stages.plan.status).toBe("running");
    expect(ctx.published.length).toBe(before);
  });

  it("does not bring the folder back when a late ledger record arrives for the deleted item", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    await ctx.service.get(item.id);
    await ctx.service.remove(item.id);
    await ctx.service.handleRecords([status(`${item.id}-plan`, "done", " plan written")]);
    expect(await exists(folder(ctx, item.id))).toBe(false);
  });

  it("answers a command that was waiting behind the delete with item-not-found", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    const removing = ctx.service.remove(item.id);
    const approving = ctx.service.approve(item.id, "plan");
    await removing;
    await expect(approving).rejects.toMatchObject({ code: "item-not-found" });
    expect(await exists(folder(ctx, item.id))).toBe(false);
  });

  it("does not start a scout for a start or restart that was waiting behind the delete", async () => {
    const ctx = await setup();
    const fresh = (await ctx.service.create(NEW)).item;
    const removing = ctx.service.remove(fresh.id);
    const starting = ctx.service.start(fresh.id);
    await removing;
    await expect(starting).rejects.toMatchObject({ code: "item-not-found" });

    const running = (await ctx.service.create(NEW)).item;
    await ctx.service.start(running.id);
    const before = ctx.runner.of("dispatch").length;
    const removing2 = ctx.service.remove(running.id);
    const restarting = ctx.service.restartPlan(running.id);
    await removing2;
    await expect(restarting).rejects.toMatchObject({ code: "item-not-found" });
    expect(ctx.runner.of("dispatch")).toHaveLength(before);
    expect(await exists(folder(ctx, running.id))).toBe(false);
  });
});

describe("revising a plan the person has read", () => {
  it("starts a new scout with the comments and the earlier plan, and keeps the build from starting until the new plan is done", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await mkdir(planTaskDir(ctx.home, item.id), { recursive: true });
    await writeFile(path.join(planTaskDir(ctx.home, item.id), "plan.html"), "<p>old</p>");

    const view = await ctx.service.revisePlan(item.id, "- Drop step 2, it is risky");
    expect(statuses(view)).toMatchObject({ plan: "running", build: "awaiting-approval" });

    const req = ctx.runner.of("dispatch").at(-1)?.args[0] as DispatchRequest;
    expect(req).toMatchObject({ task: `${item.id}-plan`, role: "plan" });
    expect(req.specText).toContain("### Revising your earlier plan");
    expect(req.specText).toContain("Drop step 2, it is risky");
    expect(req.specText).toContain("Add the login route");
    // The old scout's folder was set aside, not deleted, so firstmate can write the new brief.
    await expect(stat(planTaskDir(ctx.home, item.id))).rejects.toThrow();
    expect((await readdir(ctx.home.resolve(".local", "replaced-tasks"))).some((n) => n.startsWith(`${item.id}-plan-`))).toBe(true);

    await expect(ctx.service.approve(item.id, "build")).rejects.toMatchObject({ code: "pipeline-invalid" });
    ctx.runner.report = "# The new plan\n\n1. Do it differently.";
    await ctx.service.handleRecords([status(`${item.id}-plan`, "done", " revised")]);
    const after = await ctx.service.get(item.id);
    expect(statuses(after)).toMatchObject({ plan: "done", build: "awaiting-approval" });
    expect(after.plan).toContain("Do it differently");
    await expect(ctx.service.approve(item.id, "build")).resolves.toBeDefined();
  });

  it("is only for a plan that waits for approval", async () => {
    const ctx = await setup();
    const { item } = await ctx.service.create(NEW);
    await expect(ctx.service.revisePlan(item.id, "x")).rejects.toMatchObject({ code: "pipeline-invalid" });
    await ctx.service.start(item.id);
    await expect(ctx.service.revisePlan(item.id, "x")).rejects.toMatchObject({ code: "pipeline-invalid" });
    await ctx.service.handleRecords([status(`${item.id}-plan`, "done", " plan written")]);
    await ctx.service.approve(item.id, "build");
    await expect(ctx.service.revisePlan(item.id, "x")).rejects.toMatchObject({ code: "pipeline-invalid" });
  });
});

describe("listening to the plan page", () => {
  const FEEDBACK = (prompts: string, ended: boolean) =>
    `session:\n  file: x\n  status: feedback\n  session_ended: ${ended}\nprompts[1]{uid,prompt,selector,tag,text}:\n  ${prompts}\n`;

  /** A stand-in lavish-axi: opening prints an address, the first poll returns what the test gives, and later polls wait. */
  async function lavish(firstPoll: string): Promise<LavishOptions> {
    const dir = await tempDir();
    const bin = path.join(dir, "lavish-axi");
    await writeFile(path.join(dir, "first.txt"), firstPoll);
    await writeFile(
      bin,
      `#!/bin/sh\ncase "$1" in\n  poll) if [ ! -e '${dir}/polled' ]; then touch '${dir}/polled'; cat '${dir}/first.txt'; else sleep 5; fi ;;\n  reply) ;;\n  *) printf '%s\\n' 'session:' '  url: "http://127.0.0.1:4387/session/70054418a0d21528"' '  status: opened' ;;\nesac\n`,
      { mode: 0o755 },
    );
    return { bin, timeoutMs: 5000 };
  }
  const until = async (ok: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 100 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 50));
  };

  async function withPage(opts: Parameters<typeof lavish>[0]) {
    const ctx = await setup({ lavish: await lavish(opts) });
    const item = await toBuild(ctx);
    await mkdir(planTaskDir(ctx.home, item.id), { recursive: true });
    await writeFile(path.join(planTaskDir(ctx.home, item.id), "plan.html"), "<p>plan</p>");
    return { ctx, item };
  }

  it("treats approved as approving the plan, so the build starts", async () => {
    const { ctx, item } = await withPage(FEEDBACK('"",approved,"",message,Freeform message', true));
    await ctx.service.openPlanPage(item.id);
    await until(() => ctx.runner.of("dispatch").length >= 2);
    expect(ctx.runner.of("dispatch").at(-1)?.args[0]).toMatchObject({ task: `${item.id}-build`, role: "build" });
    const events = await readStageEvents(ctx.home, (await ctx.service.get(item.id)).item);
    expect(events.some((e) => e.type === "note" && e.text.includes("Approved the plan from the Lavish page"))).toBe(true);
  });

  it("sends anything else back to a scout as feedback and keeps the build waiting", async () => {
    const { ctx, item } = await withPage(FEEDBACK('"","Please also cover rollback","",message,Freeform message', false));
    await ctx.service.openPlanPage(item.id);
    await until(() => ctx.runner.of("dispatch").length >= 2);
    const req = ctx.runner.of("dispatch").at(-1)?.args[0] as DispatchRequest;
    expect(req).toMatchObject({ task: `${item.id}-plan`, role: "plan" });
    expect(req.specText).toContain("Please also cover rollback");
    // The scout is asked first and the item says it is running after, so the dispatch being seen is not yet the item showing it. On a busy machine the gap is long.
    await until(async () => statuses(await ctx.service.get(item.id)).plan === "running");
    expect(statuses(await ctx.service.get(item.id))).toMatchObject({ plan: "running", build: "awaiting-approval" });
    await ctx.service.remove(item.id); // stops the listener
  });

  it("does not approve on output it does not understand", async () => {
    const { ctx, item } = await withPage("status: weird\napproved\n");
    await ctx.service.openPlanPage(item.id);
    await new Promise((r) => setTimeout(r, 1500));
    expect(ctx.runner.of("dispatch")).toHaveLength(1);
    expect(statuses(await ctx.service.get(item.id))).toMatchObject({ plan: "done", build: "awaiting-approval" });
  });
});

describe("Asking for changes after CI/CD", () => {
  /** An item whose PR is ready to merge, with its worker still there. */
  async function ready() {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    const task = `${item.id}-build`;
    await ctx.service.handleRecords([dispatched(task), status(task, "done", ` PR ${PR} checks green`), rec({ event: "task.pr_ready", task, pr: PR })]);
    return { ...ctx, item, task };
  }

  it("before the merge, tells the same worker and runs build to merge again", async () => {
    const { service, runner, item, task, home } = await ready();
    expect(statuses(await service.get(item.id)).merge).toBe("awaiting-approval");

    const view = await service.continueItem(item.id, "  rename the button  ");
    expect(runner.of("steer").at(-1)).toMatchObject({ args: [task, expect.stringContaining("rename the button"), undefined] });
    expect(runner.of("dispatch")).toHaveLength(2); // the scout and the first worker, no new one
    expect(view.state).toMatchObject({ round: 2, current: "build" });
    expect(statuses(view)).toMatchObject({ plan: "done", build: "running", gate: "pending", pr_ci: "pending", merge: "pending" });
    expect(await readFile(path.join(home.root, "projects", "acme-web", "items", item.id, "requests", "2.md"), "utf8")).toBe("rename the button\n");
    expect(JSON.stringify(view.events)).not.toContain("rename the button"); // the request is kept in its file, not in the log

    // The worker finishes round 2 and the item reaches the merge again.
    await service.handleRecords([status(task, "done", ` PR ${PR} checks green`), rec({ event: "task.pr_ready", task, pr: PR })]);
    expect(statuses(await service.get(item.id))).toMatchObject({ build: "done", gate: "done", pr_ci: "done", merge: "awaiting-approval" });
  });

  it("does not let the snapshot's old 'done' finish the new round of a worker that was reused", async () => {
    const { service, runner, item, task } = await ready();
    await service.continueItem(item.id, "one more thing");
    runner.snapshotRows = [{ id: task, kind: "ship", paths: { status_log: { last_event: { state: "done", note: ` PR ${PR} checks green` } } }, pr: { url: PR } }];
    await service.reconcile();
    expect(statuses(await service.get(item.id))).toMatchObject({ build: "running", gate: "pending", pr_ci: "pending", merge: "pending" });
    // A record the worker really wrote after the request is believed.
    await service.handleRecords([status(task, "done", ` PR ${PR} checks green`)]);
    expect(statuses(await service.get(item.id)).pr_ci).toBe("running");
  });

  it("writes no round when the worker cannot be told", async () => {
    const { service, runner, item, home } = await ready();
    runner.failing.add("steer");
    await expect(service.continueItem(item.id, "change it")).rejects.toMatchObject({ code: "mission-failed" });
    const view = await service.get(item.id);
    expect(view.state.round).toBe(1);
    expect(statuses(view).merge).toBe("awaiting-approval");
    expect((await readStageEvents(home, item)).some((e) => e.type === "round.started")).toBe(false);
  });

  it("after the merge, starts a new worker for the next round with the plan, the merged PR and the request", async () => {
    const { service, runner, item, task } = await ready();
    await service.approve(item.id, "merge");
    await service.handleRecords([rec({ event: "task.merged", task, via: "pr", pr: PR })]);
    expect(statuses(await service.get(item.id)).merge).toBe("done");

    const view = await service.continueItem(item.id, "also handle the empty case");
    const req = runner.of("dispatch").at(-1)?.args[0] as DispatchRequest;
    expect(req).toMatchObject({ task: `${item.id}-build-2`, role: "build" });
    expect(req.specText).toContain("### Approved plan");
    expect(req.specText).toContain(`The merged pull request: ${PR}`);
    expect(req.specText).toContain("also handle the empty case");
    expect(view.state).toMatchObject({ round: 2, current: "build" });
    expect(view.state.stages.build.task).toBe(`${item.id}-build-2`);

    // The old worker's records are ignored, and the new worker's are followed.
    await service.handleRecords([status(task, "done", ` PR ${PR} checks green`), rec({ event: "task.merged", task, via: "pr", pr: PR })]);
    expect(statuses(await service.get(item.id))).toMatchObject({ build: "running", merge: "pending" });
    const next = `${item.id}-build-2`;
    const PR2 = "https://github.com/acme/web/pull/8";
    await service.handleRecords([status(next, "done", ` PR ${PR2} checks green`), rec({ event: "task.pr_ready", task: next, pr: PR2 })]);
    const after = await service.get(item.id);
    expect(statuses(after)).toMatchObject({ build: "done", gate: "done", pr_ci: "done", merge: "awaiting-approval" });
    expect(after.state.pr).toBe(PR2);

    // A third round is possible, and removing the item stops every round's worker.
    runner.snapshotRows = [{ id: task, kind: "ship" }, { id: next, kind: "ship" }];
    await service.remove(item.id);
    expect(runner.of("retire").map((c) => c.args[0]).sort()).toEqual([task, next].sort());
  });

  it("writes no round when the new worker cannot start", async () => {
    const { service, runner, item, task, home } = await ready();
    await service.approve(item.id, "merge");
    await service.handleRecords([rec({ event: "task.merged", task, via: "pr", pr: PR })]);
    runner.dispatchError = new FactoryError("missions-unavailable", "no tmux");
    await expect(service.continueItem(item.id, "again")).rejects.toMatchObject({ code: "missions-unavailable" });
    expect((await service.get(item.id)).state.round).toBe(1);
    expect((await readStageEvents(home, item)).some((e) => e.type === "round.started")).toBe(false);
  });

  it("is refused before the PR is ready, with no text, and while stopped", async () => {
    const ctx = await setup();
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    await expect(ctx.service.continueItem(item.id, "x")).rejects.toMatchObject({ code: "pipeline-invalid" });
    await expect(ctx.service.continueItem(item.id, "   ")).rejects.toMatchObject({ code: "pipeline-invalid" });
    expect(ctx.runner.of("steer")).toHaveLength(0);

    const r = await ready();
    await r.service.reject(r.item.id, "merge");
    await expect(r.service.continueItem(r.item.id, "x")).rejects.toMatchObject({ code: "pipeline-invalid" });
  });
});

describe("tearing down finished workers itself", () => {
  const notes = async (ctx: Awaited<ReturnType<typeof setup>>, id: string) =>
    (await readStageEvents(ctx.home, (await ctx.service.get(id)).item)).flatMap((e) => (e.type === "note" ? [e.text] : []));
  const until = async (ok: () => Promise<boolean>) => {
    for (let i = 0; i < 100 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 25));
  };
  const hasNote = (ctx: Awaited<ReturnType<typeof setup>>, id: string, start: string) => async () => (await notes(ctx, id)).some((n) => n.startsWith(start));

  async function toMerged(ctx: Awaited<ReturnType<typeof setup>>) {
    const item = await toBuild(ctx);
    await ctx.service.approve(item.id, "build");
    const task = `${item.id}-build`;
    await ctx.service.handleRecords([dispatched(task), status(task, "done", ` PR ${PR} checks green`), rec({ event: "task.pr_ready", task, pr: PR })]);
    await ctx.service.approve(item.id, "merge");
    return { item, task };
  }

  it("tears a scout down once its plan is saved, without holding up the ledger, and says so in the item's log", async () => {
    const ctx = await setup({ cleanup: true });
    let release = () => {};
    ctx.cleanup.hold = new Promise<void>((r) => (release = r));
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    await ctx.service.handleRecords([status(`${item.id}-plan`, "done", " plan written")]); // returns while the teardown is still under way
    expect(statuses(await ctx.service.get(item.id))).toMatchObject({ plan: "done", build: "awaiting-approval" });
    expect((await notes(ctx, item.id)).some((n) => n.startsWith("Tore down"))).toBe(false);

    release();
    await until(hasNote(ctx, item.id, "Tore down the finished scout, which frees its worktree"));
    expect(ctx.cleanup.calls).toEqual([[`${item.id}-plan`, "plan-saved"]]);
  });

  it("tears the build worker down once its PR is merged, and says so", async () => {
    const ctx = await setup({ cleanup: true });
    const { item, task } = await toMerged(ctx);
    expect(ctx.cleanup.calls.filter(([, r]) => r === "merged"), "not before the merge").toEqual([]);
    await ctx.service.handleRecords([rec({ event: "task.merged", task, via: "pr", pr: PR })]);
    await until(hasNote(ctx, item.id, "Tore down the merged worker, which frees its worktree"));
    expect(ctx.cleanup.calls.filter(([, r]) => r === "merged")).toEqual([[task, "merged"]]);
  });

  it("says why firstmate held a worker, once, and says nothing when it was left alone for a while or held for the same reason", async () => {
    const ctx = await setup({ cleanup: true });
    ctx.cleanup.next = { outcome: "held", why: "fm-teardown.sh failed: unpushed commits: abc123", repeated: false };
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    const task = `${item.id}-plan`;
    await ctx.service.handleRecords([status(task, "done", " plan written")]);
    await until(hasNote(ctx, item.id, "Could not tear down the finished scout yet"));
    await new Promise((r) => setTimeout(r, 100)); // the note is written a moment before the teardown is marked finished
    const said = (await notes(ctx, item.id)).filter((n) => n.startsWith("Could not tear down"));
    expect(said).toEqual(["Could not tear down the finished scout yet, so it keeps its worktree: fm-teardown.sh failed: unpushed commits: abc123"]);

    ctx.runner.snapshotRows = [{ id: task, kind: "scout" }];
    ctx.cleanup.next = { outcome: "held", why: "fm-teardown.sh failed: unpushed commits: abc123", repeated: true };
    await ctx.service.reconcile();
    ctx.cleanup.next = null; // held a moment ago, so not tried
    await ctx.service.reconcile();
    await new Promise((r) => setTimeout(r, 100));
    expect((await notes(ctx, item.id)).filter((n) => n.startsWith("Could not tear down"))).toHaveLength(1);
    expect(ctx.cleanup.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("does not start a second teardown for a worker that is still being torn down", async () => {
    const ctx = await setup({ cleanup: true });
    let release = () => {};
    ctx.cleanup.hold = new Promise<void>((r) => (release = r));
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    const task = `${item.id}-plan`;
    await ctx.service.handleRecords([status(task, "done", " plan written")]);
    ctx.runner.snapshotRows = [{ id: task, kind: "scout" }];
    await ctx.service.reconcile();
    await ctx.service.reconcile();
    expect(ctx.cleanup.calls).toEqual([[task, "plan-saved"]]);
    release();
    await until(hasNote(ctx, item.id, "Tore down the finished scout"));
  });

  it("does the tearing down itself, and does not also ask the first mate to", async () => {
    const ctx = await setup({ cleanup: true, housekeeping: true });
    const { item } = await ctx.service.create(NEW);
    await ctx.service.start(item.id);
    await ctx.service.handleRecords([status(`${item.id}-plan`, "done", " plan written")]);
    await until(hasNote(ctx, item.id, "Tore down"));
    expect(ctx.cleanup.calls).toHaveLength(1);
    expect(ctx.housekeeping.calls).toEqual([]);
  });
});
