import path from "node:path";
import { describe, expect, it } from "vitest";
import { ChangesService, type ExecFn, FactoryHome, GithubClient, type StageEventInput, appendStageEvents, createItem, saveProject, writeItemFile } from "../src";
import { readSync } from "../src/changes/cache";
import { readFixture } from "./fixtures";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const T0 = Date.parse("2026-11-25T12:00:00Z");
const PULLS = readFixture("gh-pr-list.json");
const FILES = readFixture("gh-pr-files.json");

type Reply = { code?: number; stdout?: string; stderr?: string };

async function setup(reply: (args: string[]) => Reply | Promise<Reply> = (args) => ({ stdout: args[0] === "pr" ? PULLS : FILES })) {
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
  const service = new ChangesService({ home, github: new GithubClient({ exec, now: () => clock.t }), now: () => clock.t, publish: (e) => published.push(e) });
  return { home, service, clock, published, listCalls: () => calls.filter((c) => c[0] === "pr"), fileCalls: () => calls.filter((c) => c[0] === "api" && c[1]?.includes("/files")) };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const settle = (ctx: Ctx) => ctx.service.refresh({ project: "acme-web" }); // joins the fetch that a look started
const force = (ctx: Ctx) => ctx.service.refresh({ project: "acme-web", force: true });
const numbers = async (ctx: Ctx, opts: Parameters<ChangesService["overview"]>[0]) => (await ctx.service.overview(opts)).pulls.map((p) => p.number);

async function itemFor(ctx: Ctx, pr: string) {
  const it = await createItem(ctx.home, { project: "acme-web", title: "Fix the last line", idea: "The README must end with a newline." });
  const s = (stage: string, status: string, extra: object = {}) => ({ type: "stage.status", stage, status, ...extra }) as StageEventInput;
  // The stage rules skip a pull request that comes before the stages that lead to it, so the item goes the whole way.
  await appendStageEvents(ctx.home, it, [
    s("plan", "running"),
    s("plan", "done"),
    s("build", "awaiting-approval"),
    { type: "approval", stage: "build", decision: "approved" },
    s("build", "running"),
    s("build", "done"),
    s("gate", "running"),
    s("gate", "done"),
    s("pr_ci", "running", { pr }),
  ]);
  await writeItemFile(ctx.home, it, "plan.md", "# Plan\nAdd the newline.");
  return it;
}

describe("the list of pull requests", () => {
  it("answers at once from an empty cache, then holds what GitHub said", async () => {
    const ctx = await setup();
    const first = await ctx.service.overview({ project: "acme-web" });
    expect(first.pulls).toEqual([]);
    expect(first.projects[0]).toMatchObject({ repo: "acme/web", pulls: { state: "never" } });
    await settle(ctx);
    const second = await ctx.service.overview({ project: "acme-web" });
    expect(second.projects[0]?.pulls.state).toBe("ok");
    expect(second.pulls.map((p) => p.number)).toEqual([11808, 11799, 6]);
    expect(ctx.published).toEqual([{ type: "changes.updated", data: { project: "acme-web" } }]);
  });

  it("orders by when each change happened, and filters by state", async () => {
    const ctx = await setup();
    await settle(ctx);
    expect(await numbers(ctx, { state: "merged" })).toEqual([6]);
    expect(await numbers(ctx, { state: "open" })).toEqual([11799]);
    expect(await numbers(ctx, { state: "closed" })).toEqual([11808]);
    expect(await numbers(ctx, { state: "active" })).toEqual([11799, 6]);
    expect(await numbers(ctx, { limit: 1 })).toEqual([11808]);
  });

  it("does not ask GitHub for a project that is not on github.com", async () => {
    const ctx = await setup();
    const res = await ctx.service.overview({ project: "local-only" });
    expect(res.projects[0]).toMatchObject({ repo: null, pulls: { state: "no-github" } });
    await ctx.service.refresh({ project: "local-only", force: true });
    expect(ctx.listCalls()).toEqual([]);
    await expect(ctx.service.overview({ project: "nope" })).rejects.toMatchObject({ code: "project-invalid" });
  });

  it("serves a fresh cache without asking again, and asks in the background once it is old", async () => {
    const ctx = await setup();
    await settle(ctx);
    await ctx.service.overview({ project: "acme-web" });
    expect(ctx.listCalls()).toHaveLength(1);
    ctx.clock.t += 121_000;
    expect((await ctx.service.overview({ project: "acme-web" })).projects[0]?.pulls.state).toBe("stale");
    await settle(ctx);
    expect(ctx.listCalls()).toHaveLength(2);
  });

  it("keeps a minimum gap between asks, unless forced, and shares one fetch between callers", async () => {
    const ctx = await setup();
    await Promise.all([settle(ctx), settle(ctx)]);
    expect(ctx.listCalls()).toHaveLength(1);
    ctx.clock.t += 5_000;
    await settle(ctx);
    expect(ctx.listCalls()).toHaveLength(1);
    await force(ctx);
    expect(ctx.listCalls()).toHaveLength(2);
  });

  it("waits out a rate limit, even when forced, and keeps what it had", async () => {
    let limited = false;
    const ctx = await setup((args) => {
      if (!limited) return { stdout: PULLS };
      return args[0] === "api" ? { stdout: String((T0 + 600_000) / 1000) } : { code: 1, stderr: "API rate limit exceeded" };
    });
    await settle(ctx);
    limited = true;
    ctx.clock.t += 60_000;
    await force(ctx);
    const view = await ctx.service.overview({ project: "acme-web" });
    expect(view.projects[0]?.pulls).toMatchObject({ state: "rate-limited", backoff_until: new Date(T0 + 600_000).toISOString() });
    expect(view.pulls).toHaveLength(3);
    const before = ctx.listCalls().length;
    await force(ctx);
    expect(ctx.listCalls()).toHaveLength(before);
  });

  it("says when gh is signed out, and keeps when the list was last read through a failed fetch", async () => {
    let ok = true;
    const ctx = await setup(() => (ok ? { stdout: PULLS } : { code: 4, stderr: "gh auth login" }));
    await settle(ctx);
    const read = (await readSync(ctx.home, "acme/web"))?.fetched_at;
    ok = false;
    await force(ctx);
    expect((await ctx.service.overview({ project: "acme-web" })).projects[0]?.pulls).toMatchObject({ state: "signed-out", fetched_at: read });
  });

  it("attaches the intent: the factory item first, the description after", async () => {
    const ctx = await setup();
    await itemFor(ctx, "https://github.com/acme/web/pull/6");
    await settle(ctx);
    const by = Object.fromEntries((await ctx.service.overview({ project: "acme-web" })).pulls.map((p) => [p.number, p.intent]));
    expect(by[6]).toMatchObject({ source: "factory-item", title: "Fix the last line", text: "The README must end with a newline.", plan_excerpt: null });
    expect(by[11799]).toMatchObject({ source: "pr", text: "Added a new feature.txt file for GitHub Pull Request practice." });
    expect(by[11808]).toMatchObject({ source: "pr", text: "temporary diagnostic" });
  });
});

describe("one pull request", () => {
  it("reads its files when it is opened, keeps them for a merged one, and adds the plan", async () => {
    const ctx = await setup();
    await itemFor(ctx, "https://github.com/acme/web/pull/6");
    await settle(ctx);
    const one = await ctx.service.detail("acme-web", 6);
    expect(one.files.map((f) => f.filename)).toEqual(["README"]);
    expect(one.files_error).toBeNull();
    expect(one.pull.intent).toMatchObject({ source: "factory-item", plan_excerpt: "# Plan\nAdd the newline." });
    await ctx.service.detail("acme-web", 6);
    expect(ctx.fileCalls()).toHaveLength(1);
  });

  it("reads an open one again when it has moved", async () => {
    let updated = "2026-11-26T17:17:44Z";
    const moved = () => JSON.stringify((JSON.parse(PULLS) as { number: number }[]).map((p) => (p.number === 11799 ? { ...p, updatedAt: updated } : p)));
    const ctx = await setup((args) => ({ stdout: args[0] === "pr" ? moved() : FILES }));
    await settle(ctx);
    await ctx.service.detail("acme-web", 11799);
    await ctx.service.detail("acme-web", 11799);
    expect(ctx.fileCalls()).toHaveLength(1);
    updated = "2026-11-27T00:00:00Z";
    await force(ctx);
    await ctx.service.detail("acme-web", 11799);
    expect(ctx.fileCalls()).toHaveLength(2);
  });

  it("shares one read between two people opening it at once", async () => {
    const ctx = await setup();
    await settle(ctx);
    await Promise.all([ctx.service.detail("acme-web", 6), ctx.service.detail("acme-web", 6)]);
    expect(ctx.fileCalls()).toHaveLength(1);
  });

  it("shows the error, and the files read before, when GitHub cannot be reached", async () => {
    let updated = "2026-11-26T17:17:44Z";
    let fail = false;
    const moved = () => JSON.stringify((JSON.parse(PULLS) as { number: number }[]).map((p) => (p.number === 11799 ? { ...p, updatedAt: updated } : p)));
    const ctx = await setup((args) => (args[0] === "pr" ? { stdout: moved() } : fail ? { code: 1, stderr: "boom" } : { stdout: FILES }));
    await settle(ctx);
    expect((await ctx.service.detail("acme-web", 11799)).files_error).toBeNull();
    updated = "2026-11-27T00:00:00Z";
    fail = true;
    await force(ctx);
    const res = await ctx.service.detail("acme-web", 11799);
    expect(res.files.map((f) => f.filename)).toEqual(["README"]);
    expect(res.files_error).toMatch(/could not read the files/);
  });

  it("remembers a rate limit hit while reading files", async () => {
    const ctx = await setup((args) => {
      if (args[0] === "pr") return { stdout: PULLS };
      if (args[1] === "rate_limit") return { stdout: String((T0 + 600_000) / 1000) };
      return { code: 1, stderr: "API rate limit exceeded" };
    });
    await settle(ctx);
    expect((await ctx.service.detail("acme-web", 6)).files_error).toMatch(/rate limit/);
    expect((await readSync(ctx.home, "acme/web"))?.backoff_until).toBe(new Date(T0 + 600_000).toISOString());
    const after = ctx.fileCalls().length;
    expect((await ctx.service.detail("acme-web", 6)).files_error).toMatch(/rate limit/);
    expect(ctx.fileCalls()).toHaveLength(after);
  });

  it("says a pull request it has not read does not exist, and a project off github.com has none", async () => {
    const ctx = await setup();
    await settle(ctx);
    await expect(ctx.service.detail("acme-web", 424242)).rejects.toMatchObject({ code: "pull-not-found" });
    await expect(ctx.service.detail("local-only", 6)).rejects.toMatchObject({ code: "pull-not-found" });
    await expect(ctx.service.detail("nope", 6)).rejects.toMatchObject({ code: "project-invalid" });
  });
});
