import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ActivityService,
  type ExecFn,
  factoryEvents,
  FactoryHome,
  GithubClient,
  type StageEventInput,
  appendStageEvents,
  createItem,
  readSync,
  saveProject,
  writeSync,
} from "../src";
import { readFixture } from "./fixtures";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const T0 = Date.parse("2026-11-25T12:00:00Z");
const RUNS = readFixture("gh-run-list.with-titles.json");

type Reply = { code?: number; stdout?: string; stderr?: string };

async function setup(reply: (args: string[]) => Reply | Promise<Reply> = () => ({ stdout: RUNS })) {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await saveProject(home, { name: "local-only", remote: "/srv/git/local.git" });
  const calls: string[][] = [];
  const exec: ExecFn = async (_f, args) => {
    calls.push(args);
    const r = await reply(args);
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  const clock = { t: T0 };
  const published: { type: string; data: { project: string } }[] = [];
  const service = new ActivityService({ home, github: new GithubClient({ exec, now: () => clock.t }), now: () => clock.t, publish: (e) => published.push(e) });
  const runCalls = () => calls.filter((c) => c[0] === "run");
  return { home, service, calls, runCalls, clock, published };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

async function settle(ctx: Ctx, project = "acme-web") {
  await ctx.service.refresh({ project }); // joins the fetch that a look started
}

/** An item that went all the way to a PR waiting for approval to merge. */
async function item(ctx: Ctx, title = "Add login", pr = "https://github.com/acme/web/pull/7") {
  const it = await createItem(ctx.home, { project: "acme-web", title, idea: "Let people sign in." });
  const s = (stage: string, status: string, extra: object = {}) => ({ type: "stage.status", stage, status, ...extra }) as StageEventInput;
  await appendStageEvents(ctx.home, it, [
    s("plan", "running", { detail: "Scout is writing the plan" }),
    s("plan", "done", { detail: "Plan written" }),
    s("build", "awaiting-approval", { detail: "Approve the plan to start building" }),
    { type: "approval", stage: "build", decision: "approved" },
    s("build", "running", { detail: "Worker is building" }),
    s("build", "done"),
    s("gate", "running"),
    s("gate", "done", { detail: "Gate passed" }),
    s("pr_ci", "running", { pr, detail: "PR opened, checks are green" }),
    { type: "note", text: "Gate decision sent: approve the review step" },
  ]);
  return it;
}

describe("the merged timeline", () => {
  it("puts what GitHub ran and what the factory did in one list, newest first", async () => {
    const ctx = await setup();
    await item(ctx);
    await ctx.service.overview({ project: "acme-web" }); // the first look starts a fetch
    await settle(ctx);
    const { events } = await ctx.service.overview({ project: "acme-web" });

    expect(new Set(events.map((e) => e.source))).toEqual(new Set(["ci", "factory"]));
    const times = events.map((e) => e.ts);
    expect([...times].sort().reverse()).toEqual(times);
    expect(events.find((e) => e.source === "ci")).toMatchObject({
      kind: "ci.run",
      title: "CI passed",
      detail: "feature/multiply · pull_request · feat: add multiply function to calc",
      tone: "success",
      url: expect.stringMatching(/^https:\/\/github\.com\/acme\/web\/actions\/runs\/\d+$/),
    });
  });

  it("describes what the factory did in its own words, with the item it belongs to", async () => {
    const ctx = await setup();
    const it = await item(ctx, "Add login");
    const { events } = await ctx.service.overview({ source: "factory" });
    const titles = events.map((e) => e.title);
    expect(titles).toEqual(expect.arrayContaining(["Item created", "Plan started", "Plan done", "Build needs approval", "Build approved", "Build started", "Build done", "Gate started", "Gate done", "PR & CI started", "Note"]));
    expect(events.every((e) => e.source === "factory" && e.item === it.id && e.item_title === "Add login")).toBe(true);
    expect(events.find((e) => e.kind === "approval.approved")).toMatchObject({ tone: "success" });
    expect(events.find((e) => e.kind === "stage.awaiting-approval")).toMatchObject({ tone: "warning", detail: "Approve the plan to start building" });
    expect(events.find((e) => e.kind === "note")).toMatchObject({ detail: "Gate decision sent: approve the review step" });
  });

  it("keeps an item's own order for events that happened in the same second, newest first", async () => {
    const same = "2026-11-25T12:00:00.000Z";
    const stage = (status: string) => ({ ts: same, type: "stage.status" as const, stage: "plan" as const, status: status as "running" });
    const events = factoryEvents("acme-web", null, { id: "w-0a1b2c3d", title: "T", created_at: same }, [stage("running"), { ...stage("done"), status: "done" as const }, { ts: same, type: "note" as const, text: "n" }], { plan: "Plan" });
    const newestFirst = [...events].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : a.id < b.id ? 1 : -1)).map((e) => e.title);
    expect(newestFirst).toEqual(["Note", "Plan done", "Plan started", "Item created"]);
    // And the ids are unique.
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
  });

  it("links a pull request only when it belongs to the project's own repository, and rebuilds the address", async () => {
    const own = await setup();
    await item(own, "Own", "https://github.com/acme/web/pull/7");
    expect((await own.service.overview({ source: "factory" })).events.find((e) => e.kind === "stage.running" && e.url)?.url).toBe("https://github.com/acme/web/pull/7");

    const foreign = await setup();
    await item(foreign, "Foreign", "https://github.com/someone-else/web/pull/7");
    expect((await foreign.service.overview({ source: "factory" })).events.some((e) => e.url !== null)).toBe(false);

    const odd = await setup();
    await item(odd, "Odd", "https://evil.example/acme/web/pull/7");
    expect((await odd.service.overview({ source: "factory" })).events.some((e) => e.url !== null)).toBe(false);
  });

  it("filters by source, and by project, and keeps to a limit", async () => {
    const ctx = await setup();
    await item(ctx);
    await ctx.service.overview({ project: "acme-web" });
    await settle(ctx);

    const ci = await ctx.service.overview({ source: "ci" });
    expect(ci.events.every((e) => e.source === "ci")).toBe(true);
    const factory = await ctx.service.overview({ source: "factory" });
    expect(factory.events.every((e) => e.source === "factory")).toBe(true);
    expect(ci.events.length + factory.events.length).toBe((await ctx.service.overview({})).events.length);

    expect((await ctx.service.overview({ limit: 3 })).events).toHaveLength(3);
    expect((await ctx.service.overview({ limit: 0 })).events).toHaveLength(1); // at least one
    expect((await ctx.service.overview({ project: "local-only" })).events).toEqual([]);
    await expect(ctx.service.overview({ project: "nope" })).rejects.toMatchObject({ code: "project-invalid" });
  });

  it("asks GitHub nothing when only the factory's own events are wanted", async () => {
    const ctx = await setup();
    await item(ctx);
    await ctx.service.overview({ source: "factory" });
    expect(ctx.calls).toEqual([]);
  });

  it("places a run that is still going at its start, and a finished one at its end, with the right words", async () => {
    const mk = (id: number, status: string, conclusion: string | null, created: string, updated: string) => ({ databaseId: id, workflowName: "CI", displayTitle: `t${id}`, status, conclusion, headBranch: "main", event: "push", createdAt: created, updatedAt: updated });
    const ctx = await setup(() => ({
      stdout: JSON.stringify([
        mk(1, "in_progress", null, "2026-11-25T11:00:00Z", "2026-11-25T11:30:00Z"),
        mk(2, "queued", null, "2026-11-25T10:50:00Z", "2026-11-25T10:50:00Z"),
        mk(3, "completed", "failure", "2026-11-25T10:00:00Z", "2026-11-25T10:09:00Z"),
        mk(4, "completed", "cancelled", "2026-11-25T09:00:00Z", "2026-11-25T09:01:00Z"),
        mk(5, "completed", "timed_out", "2026-11-25T08:00:00Z", "2026-11-25T08:59:00Z"),
        mk(6, "completed", "action_required", "2026-11-25T07:00:00Z", "2026-11-25T07:01:00Z"),
        mk(7, "completed", "something_new", "2026-11-25T06:00:00Z", "2026-11-25T06:01:00Z"),
      ]),
    }));
    await ctx.service.overview({ project: "acme-web" });
    await settle(ctx);
    const byId = Object.fromEntries((await ctx.service.overview({ source: "ci" })).events.map((e) => [e.id, e]));
    expect(byId["ci:1"]).toMatchObject({ title: "CI is running", ts: "2026-11-25T11:00:00Z", tone: "info" });
    expect(byId["ci:2"]).toMatchObject({ title: "CI is queued", tone: "info" });
    expect(byId["ci:3"]).toMatchObject({ title: "CI failed", ts: "2026-11-25T10:09:00Z", tone: "failure" });
    expect(byId["ci:4"]).toMatchObject({ title: "CI was cancelled", tone: "neutral" });
    expect(byId["ci:5"]).toMatchObject({ title: "CI timed out", tone: "failure" });
    expect(byId["ci:6"]).toMatchObject({ title: "CI needs action", tone: "warning" });
    expect(byId["ci:7"]).toMatchObject({ title: "CI something new", tone: "neutral" });
  });
});

describe("the state of GitHub for a project", () => {
  it("starts as never fetched, fetches in the background when looked at, and then reports ok with the newest run of each workflow", async () => {
    const ctx = await setup();
    const first = await ctx.service.overview({ project: "acme-web" });
    expect(first.projects[0]).toMatchObject({ name: "acme-web", repo: "acme/web", ci: { state: "never", latest: [] } });
    await settle(ctx);
    expect(ctx.published).toEqual([{ type: "activity.updated", data: { project: "acme-web" } }]);

    const second = (await ctx.service.overview({ project: "acme-web" })).projects[0];
    expect(second?.ci).toMatchObject({ state: "ok", fetched_at: new Date(T0).toISOString(), message: null, backoff_until: null, refreshing: false });
    expect(second?.ci.latest).toEqual([expect.objectContaining({ workflow: "CI", status: "completed", conclusion: "success", url: expect.stringContaining("/actions/runs/") })]);
  });

  it("answers at once and does not wait for GitHub", async () => {
    let release: (r: Reply) => void = () => undefined;
    const ctx = await setup(() => new Promise<Reply>((resolve) => (release = resolve)));
    const overview = await ctx.service.overview({ project: "acme-web" }); // would hang if it waited
    expect(overview.projects[0]?.ci.state).toBe("never");
    expect((await ctx.service.overview({ project: "acme-web" })).projects[0]?.ci.refreshing).toBe(true);
    release({ stdout: RUNS });
    await settle(ctx);
    expect((await ctx.service.overview({ project: "acme-web" })).projects[0]?.ci.state).toBe("ok");
  });

  it("goes stale after a couple of minutes and fetches again when somebody looks", async () => {
    const ctx = await setup();
    await ctx.service.overview({ project: "acme-web" });
    await settle(ctx);
    expect(ctx.runCalls()).toHaveLength(1);

    ctx.clock.t += 60_000;
    await ctx.service.overview({ project: "acme-web" });
    expect(ctx.runCalls()).toHaveLength(1); // still fresh

    ctx.clock.t += 120_000;
    expect((await ctx.service.overview({ project: "acme-web" })).projects[0]?.ci.state).toBe("stale");
    await settle(ctx);
    expect(ctx.runCalls()).toHaveLength(2);
    expect((await ctx.service.overview({ project: "acme-web" })).projects[0]?.ci.state).toBe("ok");
  });

  it("never asks about a repository that is not on github.com", async () => {
    const ctx = await setup();
    const o = await ctx.service.overview({ project: "local-only" });
    expect(o.projects[0]).toMatchObject({ repo: null, ci: { state: "no-github", message: expect.stringContaining("not on github.com") } });
    await ctx.service.refresh({ project: "local-only", force: true });
    expect(ctx.calls).toEqual([]);
  });
});

describe("when GitHub cannot be read", () => {
  it("waits out a rate limit, keeps what it had, and says when it ends", async () => {
    const reset = Math.floor((T0 + 3_600_000) / 1000);
    let limited = false;
    const ctx = await setup((args) => (args[0] === "api" ? { stdout: `${reset}\n` } : limited ? { code: 1, stderr: "HTTP 403: API rate limit exceeded" } : { stdout: RUNS }));
    await ctx.service.overview({ project: "acme-web" });
    await settle(ctx);
    const before = (await ctx.service.overview({ project: "acme-web" })).events.length;

    limited = true;
    ctx.clock.t += 200_000;
    await ctx.service.refresh({ project: "acme-web", force: true });
    const state = (await ctx.service.overview({ project: "acme-web" })).projects[0]?.ci;
    expect(state).toMatchObject({ state: "rate-limited", backoff_until: new Date(reset * 1000).toISOString(), message: expect.stringContaining("rate limit") });
    expect((await ctx.service.overview({ project: "acme-web" })).events.length).toBe(before); // the timeline did not empty

    // Nothing asks GitHub again until the limit ends, however it is asked, even when forced.
    const asked = ctx.runCalls().length;
    ctx.clock.t += 600_000;
    await ctx.service.refresh({ project: "acme-web", force: true });
    await ctx.service.overview({ project: "acme-web" });
    await settle(ctx);
    expect(ctx.runCalls().length).toBe(asked);

    // After it ends, the next look fetches again and the state clears.
    limited = false;
    ctx.clock.t = reset * 1000 + 1000;
    await ctx.service.overview({ project: "acme-web" });
    await settle(ctx);
    expect((await ctx.service.overview({ project: "acme-web" })).projects[0]?.ci).toMatchObject({ state: "ok", backoff_until: null, message: null });
  });

  it("names each other cause, so the screen can say what to do", async () => {
    const cases: [Reply, string, RegExp][] = [
      [{ code: 127 }, "gh-missing", /not installed/],
      [{ code: 1, stderr: "gh auth login" }, "signed-out", /gh auth login/],
      [{ code: 1, stderr: "HTTP 404: Not Found" }, "not-found", /not found/],
      [{ code: 1, stderr: "boom" }, "error", /could not list/],
    ];
    for (const [reply, state, message] of cases) {
      const ctx = await setup(() => reply);
      await ctx.service.overview({ project: "acme-web" });
      await settle(ctx);
      const ci = (await ctx.service.overview({ project: "acme-web" })).projects[0]?.ci;
      expect(ci?.state, state).toBe(state);
      expect(ci?.message, state).toMatch(message);
      expect(ctx.published, state).toHaveLength(1); // pages are told, so they show it
    }
  });

  it("recovers by itself after a failure", async () => {
    let signedOut = true;
    const ctx = await setup(() => (signedOut ? { code: 1, stderr: "gh auth login" } : { stdout: RUNS }));
    await ctx.service.overview({ project: "acme-web" });
    await settle(ctx);
    expect((await ctx.service.overview({ project: "acme-web" })).projects[0]?.ci.state).toBe("signed-out");
    signedOut = false;
    ctx.clock.t += 60_000;
    await ctx.service.overview({ project: "acme-web" });
    await settle(ctx);
    expect((await ctx.service.overview({ project: "acme-web" })).projects[0]?.ci).toMatchObject({ state: "ok", message: null });
  });
});

describe("how often GitHub is asked", () => {
  it("asks once for any number of looks at the same moment", async () => {
    const ctx = await setup();
    await Promise.all([ctx.service.overview({}), ctx.service.overview({}), ctx.service.overview({ project: "acme-web" })]);
    await settle(ctx);
    expect(ctx.runCalls()).toHaveLength(1);
  });

  it("keeps a minimum gap between asks, which only a person's refresh can override", async () => {
    const ctx = await setup();
    await ctx.service.refresh({ project: "acme-web" });
    ctx.clock.t += 10_000;
    await ctx.service.refresh({ project: "acme-web" });
    expect(ctx.runCalls()).toHaveLength(1);
    await ctx.service.refresh({ project: "acme-web", force: true });
    expect(ctx.runCalls()).toHaveLength(2);
    ctx.clock.t += 31_000;
    await ctx.service.refresh({ project: "acme-web" });
    expect(ctx.runCalls()).toHaveLength(3);
  });

  it("joins a fetch that is already running, even when it is forced, and waits for it to finish", async () => {
    let release: (r: Reply) => void = () => undefined;
    const ctx = await setup(() => new Promise<Reply>((resolve) => (release = resolve)));
    let done = 0;
    const first = ctx.service.refresh({ project: "acme-web", force: true }).then(() => done++);
    const second = ctx.service.refresh({ project: "acme-web", force: true }).then(() => done++);
    const third = ctx.service.refresh({ project: "acme-web" }).then(() => done++);
    await new Promise((r) => setTimeout(r, 30));
    expect(ctx.runCalls()).toHaveLength(1); // one question for three askers
    expect(done).toBe(0); // and nobody was told it was finished early

    release({ stdout: RUNS });
    await Promise.all([first, second, third]);
    expect(done).toBe(3);
    expect((await ctx.service.overview({ project: "acme-web" })).projects[0]?.ci.state).toBe("ok");
    expect(ctx.published).toHaveLength(1);
  });

  it("does nothing on its own: GitHub is not asked while nobody looks", async () => {
    const ctx = await setup();
    await item(ctx);
    ctx.clock.t += 24 * 3_600_000;
    expect(ctx.calls).toEqual([]);
    expect(await readSync(ctx.home, "acme/web")).toBeNull();
  });
});

describe("a cache from an earlier run of the server", () => {
  it("is shown at once, before GitHub has answered", async () => {
    const ctx = await setup();
    await ctx.service.refresh({ project: "acme-web" });
    // A new server process: nothing in memory, the cache on disk.
    const fresh = new ActivityService({ home: ctx.home, github: new GithubClient({ exec: async () => new Promise(() => undefined) }), now: () => ctx.clock.t });
    const o = await fresh.overview({ project: "acme-web", source: "ci" });
    expect(o.events.length).toBeGreaterThan(0);
    expect(o.projects[0]?.ci.state).toBe("ok");
    await writeSync(ctx.home, { repo: "acme/web", fetched_at: null, error_reason: null, error_message: null, backoff_until: null });
  });
});
