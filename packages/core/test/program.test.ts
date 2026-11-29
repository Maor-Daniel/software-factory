import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Chunk,
  type DispatchRequest,
  FactoryError,
  FactoryHome,
  type FleetSnapshot,
  type ItemState,
  type LedgerRecord,
  MAX_ITEM_IDEA_CHARS,
  type MissionRunner,
  PipelineService,
  ProgramService,
  type Run,
  WorkItemSchema,
  buildChunkIdea,
  chunkProblem,
  deriveChunkStatus,
  parseLedgerRecord,
  readChunks,
  readProgram,
  saveProject,
  setLocalPath,
  writeProgram,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const chunk = (id: string, depends_on: string[] = [], extra: Partial<Chunk> = {}): Chunk => ({ id, title: `Title ${id}`, spec: `Do ${id}`, acceptance: [`${id} works`], depends_on, queued: false, ...extra });

describe("schema", () => {
  it("takes an idea of 60,000 characters and refuses more; old short items still parse", () => {
    const base = { id: "w-00000000", project: "acme-web", title: "t", created_at: "x" };
    expect(MAX_ITEM_IDEA_CHARS).toBe(60_000);
    expect(WorkItemSchema.safeParse({ ...base, idea: "a".repeat(60_000) }).success).toBe(true);
    expect(WorkItemSchema.safeParse({ ...base, idea: "a".repeat(60_001) }).success).toBe(false);
    expect(WorkItemSchema.parse({ ...base, idea: "short" }).program).toBeUndefined();
  });

  it("finds duplicate ids, unknown and self dependencies, cycles and too many chunks", () => {
    expect(chunkProblem([chunk("a"), chunk("b", ["a"])])).toBeNull();
    expect(chunkProblem([chunk("a"), chunk("a")])).toMatch(/Two chunks/);
    expect(chunkProblem([chunk("a", ["zz"])])).toMatch(/not in the program/);
    expect(chunkProblem([chunk("a", ["a"])])).toMatch(/itself/);
    expect(chunkProblem([chunk("a", ["b"]), chunk("b", ["c"]), chunk("c", ["a"]), chunk("d")])).toMatch(/a, b, c/);
    expect(chunkProblem(Array.from({ length: 13 }, (_, i) => chunk(`c${i}`)))).toMatch(/at most 12/);
  });
});

describe("deriveChunkStatus", () => {
  const stages = (over: Record<string, string>) =>
    ({ stages: Object.fromEntries(["brief", "plan", "build", "gate", "pr_ci", "merge"].map((s) => [s, { status: over[s] ?? "pending" }])), stopped: false }) as unknown as ItemState;
  it("covers every status", () => {
    expect(deriveChunkStatus({ queued: false }, null, false)).toBe("not-ready");
    expect(deriveChunkStatus({ queued: false }, null, true)).toBe("ready");
    expect(deriveChunkStatus({ queued: true }, null, true)).toBe("queued");
    expect(deriveChunkStatus({ queued: true }, null, false)).toBe("not-ready");
    expect(deriveChunkStatus({ queued: false }, "missing", true)).toBe("detached");
    expect(deriveChunkStatus({ queued: false }, stages({ plan: "running" }), true)).toBe("running");
    expect(deriveChunkStatus({ queued: false }, stages({ plan: "awaiting-approval" }), true)).toBe("needs-you");
    expect(deriveChunkStatus({ queued: false }, stages({ build: "needs-human" }), true)).toBe("needs-you");
    expect(deriveChunkStatus({ queued: false }, { ...stages({}), stopped: true }, true)).toBe("needs-you");
    expect(deriveChunkStatus({ queued: false }, stages({ merge: "done" }), true)).toBe("done");
  });
});

describe("buildChunkIdea", () => {
  const program = { title: "Big thing", goal: "Build it all" };
  it("holds the spec, acceptance, merged dependency summaries and the shared context", () => {
    const idea = buildChunkIdea(program, "Use pnpm.", chunk("b", ["a"]), [chunk("a", [], { summary: "added the store" })]);
    for (const part of ["Big thing", "Build it all", "Do b", "- b works", "a: Title a (added the store)", "Use pnpm."]) expect(idea).toContain(part);
  });
  it("fails with the number when over the cap, and never cuts", () => {
    const big = chunk("a", [], { spec: "x".repeat(8000) });
    expect(() => buildChunkIdea({ title: "t", goal: "g".repeat(20_000) }, "c".repeat(20_000), big, [])).not.toThrow();
    expect(() => buildChunkIdea({ title: "t", goal: "g" }, "c".repeat(MAX_ITEM_IDEA_CHARS), big, [])).toThrow(/is \d+ characters, over the limit of 60000/);
  });
});

describe("readChunks", () => {
  const env = (chunks: unknown) => JSON.stringify({ is_error: false, structured_output: { chunks }, total_cost_usd: 0.01 });
  it("accepts a valid plan and refuses cycles, unknown dependencies and ids of launched chunks", () => {
    expect(readChunks(env([chunk("a"), chunk("b", ["a"])]), [])).toMatchObject({ chunks: [{ id: "a" }, { id: "b" }], cost: 0.01 });
    expect(readChunks(env([chunk("a", ["b"]), chunk("b", ["a"])]), [])).toMatchObject({ failure: expect.stringContaining("circle") });
    expect(readChunks(env([chunk("a", ["x"])]), [])).toMatchObject({ failure: expect.stringContaining("not in the program") });
    expect(readChunks(env([chunk("a")]), [chunk("a", [], { item: "w-00000001" })])).toMatchObject({ failure: expect.stringContaining("already used") });
    expect(readChunks(env([chunk("n", ["a"])]), [chunk("a", [], { item: "w-00000001" })])).toMatchObject({ chunks: [{ id: "n" }] });
    expect(readChunks("nope", [])).toMatchObject({ failure: expect.any(String) });
  });
});

// ---- service ----------------------------------------------------------------------------------------------------

const PR = "https://github.com/acme/web/pull/7";

class Runner implements MissionRunner {
  dispatched: DispatchRequest[] = [];
  full: string | null = null;
  fail: string | null = null;
  async preflight() {
    return [{ id: "firstmate", ok: true, required: true, detail: "ok" }];
  }
  async dispatch(req: DispatchRequest) {
    if (this.full) throw new FactoryError("missions-unavailable", this.full);
    if (this.fail) throw new Error(this.fail);
    this.dispatched.push(req);
    return { task: req.task, window: "w", worktree: "/tmp/w" };
  }
  async steer() {}
  async peek() {
    return "";
  }
  async pressKey() {}
  async control() {}
  async teardown() {}
  async retire() {}
  async prCheck() {}
  async prMerge() {}
  async readReport() {
    return "# plan";
  }
  async board() {
    return null;
  }
  async snapshot(): Promise<FleetSnapshot> {
    return { schema: "fm-fleet-snapshot.v1", generated: "t", tasks: [] };
  }
}

let ts = 1_795_700_000;
const rec = (r: Record<string, unknown>): LedgerRecord => {
  const parsed = parseLedgerRecord({ v: 1, ts: ts++, ...r });
  if (!parsed) throw new Error("bad record");
  return parsed;
};

const PLAN = [chunk("store"), chunk("api", ["store"]), chunk("ui", ["store"]), chunk("docs", ["api", "ui"])];
const answer = (chunks: Chunk[]) => ({ code: 0, stdout: JSON.stringify({ is_error: false, structured_output: { chunks }, total_cost_usd: 0 }), stderr: "" });

async function setup(plan: Chunk[] = PLAN) {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await setLocalPath(home, "acme-web", path.join(base, "code"));
  const runner = new Runner();
  const pipeline = new PipelineService({ home, runner, globalSkillsDir: path.join(base, "skills"), sleep: async () => {} });
  const calls: string[] = [];
  const out: { plan: Chunk[]; hook?: () => Promise<unknown> } = { plan };
  const exec: Run = async (_b, _a, o) => {
    calls.push(o.input ?? "");
    await out.hook?.();
    return answer(out.plan);
  };
  const events: string[] = [];
  const make = () => new ProgramService({ home, pipeline, exec, publish: (e) => events.push(e.type) });
  const svc = make();
  const view = await svc.create({ project: "acme-web", title: "Big feature", goal: "Build the big feature", context: "Use TypeScript." });
  return { home, runner, pipeline, svc, make, id: view.program.id, calls, out, events };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

async function approved(ctx: Ctx) {
  await ctx.svc.decompose(ctx.id);
  return ctx.svc.approve(ctx.id, (await ctx.svc.get(ctx.id)).program.version);
}

/** Runs the item of a chunk to merged, the way firstmate's records do. */
async function merge(ctx: Ctx, chunkId: string) {
  const v = (await ctx.svc.get(ctx.id)).chunks.find((c) => c.id === chunkId);
  const itemId = v?.item as string;
  await ctx.pipeline.handleRecords([rec({ event: "task.status", task: `${itemId}-plan`, state: "done", key: null, text: " plan" })]);
  await ctx.pipeline.approve(itemId, "build");
  const task = `${itemId}-build`;
  await ctx.pipeline.handleRecords([
    rec({ event: "task.dispatched", task, kind: "ship", project: "acme-web", harness: "h", model: null }),
    rec({ event: "task.status", task, state: "done", key: null, text: " built" }),
    rec({ event: "task.pr_ready", task, pr: PR }),
  ]);
  await ctx.pipeline.handleRecords([rec({ event: "task.merged", task, via: "pr", pr: PR })]);
}

const statusOf = async (ctx: Ctx, id: string) => (await ctx.svc.get(ctx.id)).chunks.find((c) => c.id === id)?.status;

describe("ProgramService", () => {
  it("decomposes, edits, and needs approval before any launch", async () => {
    const ctx = await setup();
    await expect(ctx.svc.launch(ctx.id, "store")).rejects.toMatchObject({ code: "program-invalid" });
    await ctx.svc.decompose(ctx.id);
    expect(ctx.calls[0]).toContain("Build the big feature");
    const v = await ctx.svc.get(ctx.id);
    expect(v.chunks.map((c) => [c.id, c.status])).toEqual([["store", "ready"], ["api", "not-ready"], ["ui", "not-ready"], ["docs", "not-ready"]]);
    await expect(ctx.svc.launch(ctx.id, "store")).rejects.toMatchObject({ code: "program-invalid" });
    await expect(ctx.svc.saveChunks(ctx.id, v.program.version, [chunk("a", ["b"]), chunk("b", ["a"])])).rejects.toMatchObject({ code: "program-invalid" });
    await expect(ctx.svc.saveChunks(ctx.id, v.program.version + 5, PLAN)).rejects.toMatchObject({ code: "program-conflict" });
  });

  it("launches a chunk as an ordinary item and refuses a dependent before its dependency merged", async () => {
    const ctx = await setup();
    await approved(ctx);
    await expect(ctx.svc.launch(ctx.id, "api")).rejects.toMatchObject({ code: "program-invalid", message: expect.stringContaining("waits for store") });
    const { launched, view } = await ctx.svc.launch(ctx.id, "store");
    expect(launched).toBe(true);
    const store = view.chunks.find((c) => c.id === "store");
    expect(store?.status).toBe("running");
    const item = (await ctx.pipeline.get(store?.item as string)).item;
    expect(item.program).toEqual({ id: ctx.id, chunk: "store" });
    expect(item.idea).toContain("Use TypeScript.");
    expect(ctx.runner.dispatched).toHaveLength(1);
    await expect(ctx.svc.launch(ctx.id, "store")).rejects.toMatchObject({ code: "program-invalid" });
  });

  it("a merge makes dependents ready, keeps a summary, and passes it on in the next brief", async () => {
    const ctx = await setup();
    await approved(ctx);
    await ctx.svc.launch(ctx.id, "store");
    await merge(ctx, "store");
    expect(await statusOf(ctx, "store")).toBe("done");
    expect(await statusOf(ctx, "api")).toBe("ready");
    expect((await ctx.svc.get(ctx.id)).chunks[0]?.summary).toContain(PR);
    await ctx.svc.launch(ctx.id, "api");
    const api = (await ctx.svc.get(ctx.id)).chunks.find((c) => c.id === "api");
    expect((await ctx.pipeline.get(api?.item as string)).item.idea).toContain(`store: Title store (Title store, merged as ${PR})`);
  });

  it("a full worktree pool leaves the chunk ready and says why, and a retry works", async () => {
    const ctx = await setup();
    await approved(ctx);
    ctx.runner.full = "All 16 worktrees are in use or dirty. The limit is max_trees = 16 in treehouse.toml.";
    const { launched, view } = await ctx.svc.launch(ctx.id, "store");
    expect(launched).toBe(false);
    expect(view.chunks[0]).toMatchObject({ status: "ready", waiting: expect.stringContaining("max_trees = 16") });
    expect(view.pool).toContain("max_trees");
    expect(await ctx.pipeline.list()).toHaveLength(0);
    ctx.runner.full = null;
    expect((await ctx.svc.launch(ctx.id, "store")).launched).toBe(true);
    expect((await ctx.svc.get(ctx.id)).pool).toBeNull();
  });

  it("max_running blocks a launch past the limit", async () => {
    const ctx = await setup([chunk("a"), chunk("b"), chunk("c"), chunk("d")]);
    await ctx.svc.decompose(ctx.id);
    await ctx.svc.update(ctx.id, (await ctx.svc.get(ctx.id)).program.version, { max_running: 3 });
    await ctx.svc.approve(ctx.id, (await ctx.svc.get(ctx.id)).program.version);
    for (const id of ["a", "b", "c"]) await ctx.svc.launch(ctx.id, id);
    await expect(ctx.svc.launch(ctx.id, "d")).rejects.toMatchObject({ message: expect.stringContaining("3 chunks at work") });
  });

  it("Launch all ready queues chunks, and a free slot starts the next one", async () => {
    const ctx = await setup([chunk("a"), chunk("b"), chunk("c")]);
    await ctx.svc.decompose(ctx.id);
    await ctx.svc.update(ctx.id, (await ctx.svc.get(ctx.id)).program.version, { max_running: 1 });
    await ctx.svc.approve(ctx.id, (await ctx.svc.get(ctx.id)).program.version);
    const view = await ctx.svc.launchAllReady(ctx.id);
    expect(view.chunks.map((c) => c.status)).toEqual(["running", "queued", "queued"]);
    await ctx.svc.tick();
    expect((await ctx.svc.get(ctx.id)).chunks.map((c) => c.status)).toEqual(["running", "queued", "queued"]);
    await merge(ctx, "a");
    await ctx.svc.tick();
    expect((await ctx.svc.get(ctx.id)).chunks.map((c) => c.status)).toEqual(["done", "running", "queued"]);
  });

  it("a launch that fails for another reason shows as a launch error, not as a worktree wait", async () => {
    const ctx = await setup([chunk("a"), chunk("b")]);
    await approved(ctx);
    ctx.runner.fail = "dispatch exploded";
    await expect(ctx.svc.launchAllReady(ctx.id)).rejects.toThrow("dispatch exploded");
    const view = await ctx.svc.get(ctx.id);
    expect(view.chunks[0]).toMatchObject({ status: "queued", launch_error: "dispatch exploded" });
    expect(view.chunks[0]?.waiting).toBeUndefined();
    expect(view.pool).toBeNull();
    ctx.runner.fail = null;
    await ctx.svc.tick();
    const after = await ctx.svc.get(ctx.id);
    expect(after.chunks[0]?.status).toBe("running");
    expect(after.chunks[0]?.launch_error).toBeUndefined();
  });

  it("replan refuses a result that no longer fits after a chunk launched while it was planning", async () => {
    const ctx = await setup([chunk("a")]);
    await approved(ctx);
    ctx.out.hook = async () => {
      ctx.out.hook = undefined;
      await ctx.svc.launch(ctx.id, "a");
    };
    await expect(ctx.svc.replan(ctx.id)).rejects.toMatchObject({ code: "program-invalid" });
    const view = await ctx.svc.get(ctx.id);
    expect(view.chunks.map((c) => c.id)).toEqual(["a"]);
    expect(view.chunks[0]?.status).toBe("running");
  });

  it("replan rewrites only unlaunched chunks and goes back to draft", async () => {
    const ctx = await setup();
    await approved(ctx);
    await ctx.svc.launch(ctx.id, "store");
    ctx.out.plan = [chunk("cache", ["store"]), chunk("docs2", ["cache"])];
    const view = await ctx.svc.replan(ctx.id);
    expect(view.chunks.map((c) => c.id)).toEqual(["store", "cache", "docs2"]);
    expect(view.chunks[0]?.status).toBe("running");
    expect(view.program.status).toBe("draft");
    expect(ctx.calls.at(-1)).toContain("store: Title store");
    await expect(ctx.svc.decompose(ctx.id)).rejects.toMatchObject({ code: "program-invalid" });
    await expect(ctx.svc.saveChunks(ctx.id, view.program.version, [chunk("cache", ["store"])])).rejects.toMatchObject({ message: expect.stringContaining("store was launched") });
  });

  it("rebuilds every status from files and events after a restart, and shows detached when the item is removed", async () => {
    const ctx = await setup();
    await approved(ctx);
    await ctx.svc.launch(ctx.id, "store");
    await merge(ctx, "store");
    await ctx.svc.launch(ctx.id, "api");
    const fresh = ctx.make();
    expect((await fresh.get(ctx.id)).chunks.map((c) => c.status)).toEqual(["done", "running", "ready", "not-ready"]);
    const api = (await fresh.get(ctx.id)).chunks[1];
    await ctx.pipeline.remove(api?.item as string);
    expect((await fresh.get(ctx.id)).chunks[1]?.status).toBe("detached");
    expect((await fresh.relaunch(ctx.id, "api")).launched).toBe(true);
  });

  it("refuses a secret in the goal, context or chunks, and an over-long context", async () => {
    const ctx = await setup();
    const v = await ctx.svc.get(ctx.id);
    const key = `AKIA${"A".repeat(16)}`;
    await expect(ctx.svc.update(ctx.id, v.program.version, { context: `key ${key}` })).rejects.toMatchObject({ code: "program-invalid", message: expect.not.stringContaining(key) });
    await expect(ctx.svc.update(ctx.id, v.program.version, { context: "x".repeat(20_001) })).rejects.toMatchObject({ code: "program-invalid" });
    await expect(ctx.svc.saveChunks(ctx.id, v.program.version, [chunk("a", [], { spec: key })])).rejects.toMatchObject({ code: "program-invalid" });
  });

  it("round trips through the store and lists with counts", async () => {
    const ctx = await setup();
    await approved(ctx);
    const stored = await readProgram(ctx.home, "acme-web", ctx.id);
    expect(stored?.chunks).toHaveLength(4);
    await writeProgram(ctx.home, stored as NonNullable<typeof stored>);
    const [row] = await ctx.svc.list();
    expect(row?.counts).toMatchObject({ ready: 1, "not-ready": 3 });
    await ctx.svc.remove(ctx.id);
    expect(await ctx.svc.list()).toEqual([]);
  });

  it("retries a bad answer once, then says so", async () => {
    const ctx = await setup();
    const bad = { code: 0, stdout: JSON.stringify({ is_error: false, structured_output: { chunks: [chunk("a", ["a"])] } }), stderr: "" };
    const results = [bad, answer(PLAN)];
    const svc = new ProgramService({ home: ctx.home, pipeline: ctx.pipeline, exec: async () => results.shift() ?? bad });
    await svc.decompose(ctx.id);
    expect((await svc.get(ctx.id)).chunks).toHaveLength(4);
    const svc2 = new ProgramService({ home: ctx.home, pipeline: ctx.pipeline, exec: async () => bad });
    await expect(svc2.replan(ctx.id)).rejects.toMatchObject({ code: "program-unavailable", message: expect.stringContaining("itself") });
  });
});
