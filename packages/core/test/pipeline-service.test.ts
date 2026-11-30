import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  addFileToEntry,
  createFolderReference,
  FactoryError,
  FactoryHome,
  type DispatchRequest,
  type FleetSnapshot,
  type LedgerRecord,
  type MissionRunner,
  type PipelineEvent,
  type PreflightCheck,
  PipelineService,
  addReference,
  createFileReference,
  createUrlReference,
  deleteReference,
  parseLedgerRecord,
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

  async preflight(): Promise<PreflightCheck[]> {
    return [{ id: "firstmate", ok: true, required: true, detail: "ok" }];
  }
  async dispatch(req: DispatchRequest) {
    this.calls.push({ op: "dispatch", args: [req] });
    if (this.dispatchError) throw this.dispatchError;
    return { task: req.task, window: "w", worktree: "/tmp/w" };
  }
  async steer(task: string, text: string, opts?: { resolveKey?: string }) {
    this.note("steer", task, text, opts?.resolveKey);
  }
  async peek(task: string, lines?: number) {
    this.note("peek", task, lines);
    return "pane output";
  }
  async control(task: string, action: string) {
    this.note("control", task, action);
  }
  async teardown(task: string) {
    this.note("teardown", task);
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
  async snapshot(): Promise<FleetSnapshot> {
    return { schema: "fm-fleet-snapshot.v1", generated: "t", tasks: this.snapshotRows };
  }
}

async function setup() {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await setLocalPath(home, "acme-web", path.join(base, "code"));
  const runner = new FakeRunner();
  const published: PipelineEvent[] = [];
  const service = new PipelineService({ home, runner, globalSkillsDir: path.join(base, "skills"), publish: (e) => published.push(e) });
  return { base, home, runner, service, published };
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
