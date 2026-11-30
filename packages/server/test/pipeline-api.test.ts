import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type DispatchRequest,
  FactoryError,
  FactoryHome,
  type FleetSnapshot,
  type GateService,
  type GateView,
  type LedgerRecord,
  type MissionRunner,
  PipelineService,
  firstmateHome,
  parseLedgerRecord,
  projectCloneDir,
  saveProject,
  setLocalPath,
} from "@factory/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src";

const sh = promisify(execFile);
const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const PR = "https://github.com/acme/web/pull/7";

class FakeRunner implements MissionRunner {
  calls: { op: string; args: unknown[] }[] = [];
  /** Whether a new worker can be started. By default it cannot, and the preflight says tmux is missing. */
  ready = false;
  async preflight() {
    return this.ready ? [] : [{ id: "tmux", ok: false, required: true, detail: "tmux not found. Install it, for example `brew install tmux`" }];
  }
  /** An error for starting a worker, so a start can be made to fail. */
  dispatchError: Error | null = null;
  async dispatch(req: DispatchRequest) {
    this.calls.push({ op: "dispatch", args: [req] });
    if (this.dispatchError) throw this.dispatchError;
    return { task: req.task, window: "w", worktree: "/tmp/w" };
  }
  async steer(task: string, text: string, opts?: { resolveKey?: string }) {
    this.calls.push({ op: "steer", args: [task, text, opts?.resolveKey] });
  }
  /** What the worker's terminal shows. */
  pane = "line one\nline two";
  /** Runs for each key pressed, so a test can make the screen react like a dialog does. */
  onKey: ((key: string) => void) | null = null;
  async peek(task: string, lines?: number) {
    this.calls.push({ op: "peek", args: [task, lines] });
    return this.pane;
  }
  async pressKey(task: string, key: string) {
    this.calls.push({ op: "pressKey", args: [task, key] });
    this.onKey?.(key);
  }
  async control(task: string, action: string) {
    this.calls.push({ op: "control", args: [task, action] });
  }
  async teardown() {}
  /** What the fleet lists, and an error for stopping a worker, so a delete can be made to fail. */
  snapshotRows: FleetSnapshot["tasks"] = [];
  retireError: Error | null = null;
  async retire(task: string) {
    this.calls.push({ op: "retire", args: [task] });
    if (this.retireError) throw this.retireError;
  }
  async prCheck() {}
  async prMerge(task: string, pr: string) {
    this.calls.push({ op: "prMerge", args: [task, pr] });
  }
  /** The Lavish page the worker has open. */
  boardOpen: { url: string; page: string } | null = null;
  async board(task: string) {
    this.calls.push({ op: "board", args: [task] });
    return this.boardOpen;
  }
  readonly reported: string[] = [];
  async readReport(task?: string) {
    if (task) this.reported.push(task);
    return "# Plan\n\nDo the thing.";
  }
  async snapshot(): Promise<FleetSnapshot> {
    return { schema: "fm-fleet-snapshot.v1", generated: "t", tasks: this.snapshotRows };
  }
  of(op: string) {
    return this.calls.filter((c) => c.op === op);
  }
}

let base: string;
let home: FactoryHome;
let runner: FakeRunner;
let pipeline: PipelineService;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-pipeline-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await setLocalPath(home, "acme-web", path.join(base, "code"));
  runner = new FakeRunner();
  pipeline = new PipelineService({ home, runner, globalSkillsDir: path.join(base, "skills") });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], runner, pipeline, supervisorStatus: () => null });
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function call(method: string, url: string, json?: unknown, authed = true, theApp = app) {
  const res = await theApp.request(url, {
    method,
    headers: {
      host: HOST,
      ...(authed ? { authorization: `Bearer ${TOKEN}` } : {}),
      ...(json === undefined ? {} : { "content-type": "application/json" }),
    },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}

const NEW = { project: "acme-web", title: "Add OAuth login", idea: "Let people sign in with Google." };

let ts = 1_795_600_000;
const rec = (r: Record<string, unknown>): LedgerRecord => {
  const parsed = parseLedgerRecord({ v: 1, ts: ts++, ...r });
  if (!parsed) throw new Error("bad record");
  return parsed;
};

describe("items API", () => {
  it("needs the token on every route", async () => {
    for (const [method, url] of [
      ["GET", "/api/items"],
      ["POST", "/api/items"],
      ["GET", "/api/items/w-00000000"],
      ["DELETE", "/api/items/w-00000000"],
      ["POST", "/api/items/w-00000000/start"],
      ["POST", "/api/items/w-00000000/plan/restart"],
      ["POST", "/api/items/w-00000000/worker/restart"],
      ["POST", "/api/items/w-00000000/approve"],
      ["POST", "/api/items/w-00000000/steer"],
      ["POST", "/api/items/w-00000000/continue"],
      ["GET", "/api/items/w-00000000/peek"],
      ["GET", "/api/items/w-00000000/report"],
      ["GET", "/api/items/w-00000000/board"],
      ["GET", "/api/items/w-00000000/plan/page"],
      ["POST", "/api/items/w-00000000/plan/page/open"],
      ["GET", "/api/items/w-00000000/screen"],
      ["POST", "/api/items/w-00000000/screen/answer"],
      ["GET", "/api/items/w-00000000/gate"],
      ["POST", "/api/items/w-00000000/gate/decision"],
      ["GET", "/api/items/w-00000000/gate/continue"],
      ["POST", "/api/items/w-00000000/gate/continue"],
      ["GET", "/api/missions"],
      ["POST", "/api/missions/confirm"],
      ["GET", "/api/projects/acme-web/gate"],
    ] as const) {
      expect((await call(method, url, undefined, false)).status, `${method} ${url}`).toBe(401);
    }
  });

  it("creates, lists and shows an item", async () => {
    const created = await call("POST", "/api/items", NEW);
    expect(created.status).toBe(201);
    expect(created.json.item).toMatchObject({ project: "acme-web", title: "Add OAuth login" });
    expect(created.json.state.current).toBe("plan");

    const id = created.json.item.id as string;
    const list = await call("GET", "/api/items");
    expect(list.json.items).toHaveLength(1);
    expect(list.json.items[0]).toMatchObject({ id, current: "plan" });
    expect((await call("GET", "/api/items?project=other")).json.items).toEqual([]);

    const one = await call("GET", `/api/items/${id}`);
    expect(one.status).toBe(200);
    expect(one.json.events[0]).toMatchObject({ type: "stage.status", stage: "brief", status: "done" });
    expect((await call("GET", "/api/items/w-00000000")).status).toBe(404);
  });

  it("rejects bad input with a clear status", async () => {
    expect((await call("POST", "/api/items", { ...NEW, extra: true })).status).toBe(400);
    expect((await call("POST", "/api/items", { project: "acme-web" })).status).toBe(400);
    expect((await call("POST", "/api/items", { ...NEW, title: "   " })).status).toBe(400);
    expect((await call("POST", "/api/items", { ...NEW, project: "nope" })).json.code).toBe("project-invalid");
    expect((await call("POST", "/api/items", { ...NEW, references: ["ref-nope"] })).status).toBe(409);
  });

  it("deletes an item, and then it is gone", async () => {
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    const res = await call("DELETE", `/api/items/${id}`);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true });
    expect((await call("GET", `/api/items/${id}`)).status).toBe(404);
    expect((await call("DELETE", `/api/items/${id}`)).status).toBe(404);
    expect((await call("DELETE", "/api/items/w-00000000")).status).toBe(404);
  });

  it("keeps the item when its worker cannot be stopped", async () => {
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    await call("POST", `/api/items/${id}/start`);
    runner.snapshotRows = [{ id: `${id}-plan`, kind: "scout" }];
    runner.retireError = new FactoryError("mission-failed", "teardown refused");
    const res = await call("DELETE", `/api/items/${id}`);
    expect(res.status).toBe(502);
    expect((await call("GET", `/api/items/${id}`)).status).toBe(200);
  });

  it("answers with a gateway timeout, and keeps the item startable, when the scout took too long to start", async () => {
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    runner.dispatchError = new FactoryError("mission-timeout", "Starting the worker took longer than 15 minutes, so it was stopped.");
    const res = await call("POST", `/api/items/${id}/start`);
    expect(res.status).toBe(504);
    expect(res.json).toMatchObject({ code: "mission-timeout", error: expect.stringContaining("took longer than 15 minutes") });
    expect((await call("GET", `/api/items/${id}`)).json.state.stages.plan.status).toBe("pending");

    runner.dispatchError = null;
    expect((await call("POST", `/api/items/${id}/start`)).status).toBe(200);
  });

  it("starts the plan, then refuses to start it again", async () => {
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    const started = await call("POST", `/api/items/${id}/start`);
    expect(started.status).toBe(200);
    expect(started.json.state.stages.plan.status).toBe("running");
    expect(runner.of("dispatch")).toHaveLength(1);
    expect((await call("POST", `/api/items/${id}/start`)).status).toBe(409);
  });

  it("walks approvals and rejections", async () => {
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    expect((await call("POST", `/api/items/${id}/approve`, { stage: "build" })).status).toBe(409); // nothing to approve yet
    expect((await call("POST", `/api/items/${id}/approve`, { stage: "nonsense" })).status).toBe(400);

    await call("POST", `/api/items/${id}/start`);
    await pipeline.handleRecords([rec({ event: "task.status", task: `${id}-plan`, state: "done", key: null, text: " plan written" })]);
    expect((await call("GET", `/api/items/${id}`)).json.plan).toBe("# Plan\n\nDo the thing.");

    const approved = await call("POST", `/api/items/${id}/approve`, { stage: "build" });
    expect(approved.status).toBe(200);
    expect(approved.json.state.stages.build.status).toBe("running");
    expect((runner.of("dispatch").at(-1)?.args[0] as DispatchRequest).role).toBe("build");

    const other = (await call("POST", "/api/items", NEW)).json.item.id as string;
    await call("POST", `/api/items/${other}/start`);
    await pipeline.handleRecords([rec({ event: "task.status", task: `${other}-plan`, state: "done", key: null, text: " " })]);
    const rejected = await call("POST", `/api/items/${other}/reject`, { stage: "build", reason: "not now" });
    expect(rejected.json.state).toMatchObject({ stopped: true });
    expect(rejected.json.state.stages.build.detail).toBe("Rejected: not now");
  });

  it("reopens a rejected stage over the API", async () => {
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    await call("POST", `/api/items/${id}/start`);
    await pipeline.handleRecords([rec({ event: "task.status", task: `${id}-plan`, state: "done", key: null, text: " " })]);

    expect((await call("POST", `/api/items/${id}/reopen`, { stage: "build" })).status).toBe(409); // not rejected yet
    await call("POST", `/api/items/${id}/reject`, { stage: "build", reason: "misclick" });
    expect((await call("POST", `/api/items/${id}/approve`, { stage: "build" })).json.error).toContain("Reopen it");

    const reopened = await call("POST", `/api/items/${id}/reopen`, { stage: "build" });
    expect(reopened.status).toBe(200);
    expect(reopened.json.state).toMatchObject({ stopped: false, rejected: null });
    expect(reopened.json.state.stages.build.status).toBe("awaiting-approval");
    expect((await call("POST", `/api/items/${id}/approve`, { stage: "build" })).json.state.stages.build.status).toBe("running");

    expect((await call("POST", `/api/items/${id}/reopen`, { stage: "nonsense" })).status).toBe(400);
    expect((await call("POST", `/api/items/${id}/reopen`, {})).status).toBe(400);
    expect((await call("POST", `/api/items/${id}/reopen`, undefined, false)).status).toBe(401);
  });

  it("asks for changes after the PR is ready, and refuses before", async () => {
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    await call("POST", `/api/items/${id}/start`);
    await pipeline.handleRecords([rec({ event: "task.status", task: `${id}-plan`, state: "done", key: null, text: " " })]);
    await call("POST", `/api/items/${id}/approve`, { stage: "build" });
    expect((await call("POST", `/api/items/${id}/continue`, { text: "also add tests" })).status).toBe(409); // still building

    await pipeline.handleRecords([rec({ event: "task.pr_ready", task: `${id}-build`, pr: PR })]);
    expect((await call("POST", `/api/items/${id}/continue`, {})).status).toBe(400);
    expect((await call("POST", `/api/items/${id}/continue`, { text: "   " })).status).toBe(400);
    expect((await call("POST", `/api/items/${id}/continue`, { text: "x".repeat(5000) })).status).toBe(400);
    expect((await call("POST", `/api/items/${id}/continue`, { text: "hi" }, false)).status).toBe(401);

    const res = await call("POST", `/api/items/${id}/continue`, { text: "rename the button" });
    expect(res.status).toBe(200);
    expect(res.json.state).toMatchObject({ round: 2, current: "build" });
    expect(res.json.state.stages.build.status).toBe("running");
    expect(runner.of("steer").at(-1)?.args[0]).toBe(`${id}-build`);
  });

  it("shows a worker's question only on the item itself, and answers it", async () => {
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    await call("POST", `/api/items/${id}/start`);
    const question = "SENTINEL which database?";
    await pipeline.handleRecords([rec({ event: "task.status", task: `${id}-plan`, state: "needs-decision", key: "q-1", text: ` ${question}` })]);

    expect((await call("GET", `/api/items/${id}`)).json.ask).toMatchObject({ kind: "question", text: question });
    expect(JSON.stringify((await call("GET", "/api/items")).json)).not.toContain("SENTINEL");
    expect(JSON.stringify((await call("GET", `/api/items/${id}/gate`)).json ?? {})).not.toContain("SENTINEL");

    expect((await call("POST", `/api/items/${id}/steer`, { text: "sqlite", answers_ask: true })).json).toEqual({ ok: true });
    expect(runner.of("steer").at(-1)?.args).toEqual([`${id}-plan`, "Answer from the captain to your question: sqlite", "q-1"]);
    expect((await call("POST", `/api/items/${id}/steer`, { text: "x", answers_ask: "yes" })).status).toBe(400);

    await pipeline.handleRecords([rec({ event: "task.status", task: `${id}-plan`, state: "working", key: null, text: " " })]);
    expect((await call("GET", `/api/items/${id}`)).json.ask).toBeNull();
    expect((await call("POST", `/api/items/${id}/steer`, { text: "late", answers_ask: true })).status).toBe(409);
  });

  it("steers, peeks and controls the worker that is running", async () => {
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    expect((await call("POST", `/api/items/${id}/steer`, { text: "hi" })).status).toBe(409); // nothing running yet
    expect((await call("GET", `/api/items/${id}/report`)).status).toBe(409);
    expect(runner.reported).toEqual([]);
    await call("POST", `/api/items/${id}/start`);

    expect((await call("POST", `/api/items/${id}/steer`, { text: "focus on the API" })).json).toEqual({ ok: true });
    expect(runner.of("steer").at(-1)?.args).toEqual([`${id}-plan`, "focus on the API", undefined]);
    expect((await call("POST", `/api/items/${id}/steer`, { text: "x", answers_gate: true })).status).toBe(409);
    expect((await call("POST", `/api/items/${id}/steer`, { text: "" })).status).toBe(400);
    expect((await call("POST", `/api/items/${id}/steer`, { text: "x".repeat(5000) })).status).toBe(400);

    // What the worker wrote, for a person to read: from the worker that is running, and not before there is one.
    expect((await call("GET", `/api/items/${id}/report`)).json).toEqual({ text: "# Plan\n\nDo the thing." });
    expect(runner.reported.at(-1)).toBe(`${id}-plan`);

    expect((await call("GET", `/api/items/${id}/peek?lines=5000`)).json).toEqual({ text: "line one\nline two" });
    expect(runner.of("peek").at(-1)?.args).toEqual([`${id}-plan`, 200]); // clamped
    await call("GET", `/api/items/${id}/peek?lines=abc`);
    expect(runner.of("peek").at(-1)?.args).toEqual([`${id}-plan`, 40]);

    expect((await call("POST", `/api/items/${id}/control`, { action: "interrupt" })).status).toBe(200);
    expect(runner.of("control").at(-1)?.args).toEqual([`${id}-plan`, "interrupt"]);
    expect((await call("POST", `/api/items/${id}/control`, { action: "rm -rf" })).status).toBe(400);
  });

  it("shows the dialog a worker is stopped at, and chooses an option of it only when the screen is still the one that was shown", async () => {
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    expect((await call("GET", `/api/items/${id}/screen`)).status).toBe(409); // nothing running yet
    await call("POST", `/api/items/${id}/start`);

    // At its normal prompt there is nothing to answer.
    expect((await call("GET", `/api/items/${id}/screen`)).json).toEqual({ dialog: null });

    const options = ["No, exit", "Yes, add it"];
    let selected = 0;
    const draw = () =>
      ["─".repeat(40), " Adding a new directory:", " /home/example/inbox", "", ...options.map((o, i) => (i === selected ? ` ❯ ${o}` : `   ${o}`)), "", " Enter to confirm · Esc to cancel"].join("\n");
    runner.pane = draw();
    runner.onKey = (key) => {
      if (key === "Down") selected = Math.min(1, selected + 1);
      runner.pane = key === "Enter" ? "⏺ Working…" : draw();
    };

    const shown = await call("GET", `/api/items/${id}/screen`);
    expect(shown.status).toBe(200);
    expect(shown.json.dialog.options).toEqual([
      { label: "No, exit", selected: true },
      { label: "Yes, add it", selected: false },
    ]);
    expect(shown.json.dialog.text).toContain("Adding a new directory:");
    expect(shown.json.dialog.id).toMatch(/^[0-9a-f]{12}$/);
    expect(runner.of("peek").at(-1)?.args).toEqual([`${id}-plan`, 60]);

    // A request that does not name the dialog and the option as shown is refused outright, and nothing is pressed.
    for (const bad of [{}, { dialog: shown.json.dialog.id }, { option: "Yes, add it" }, { dialog: "", option: "x" }, { dialog: shown.json.dialog.id, option: "Yes", extra: 1 }]) {
      expect((await call("POST", `/api/items/${id}/screen/answer`, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await call("POST", `/api/items/${id}/screen/answer`, { dialog: "0".repeat(65), option: "Yes" })).status).toBe(400);
    expect((await call("POST", `/api/items/${id}/screen/answer`, { dialog: shown.json.dialog.id, option: "x".repeat(301) })).status).toBe(400);
    expect((await call("POST", `/api/items/${id}/screen/answer`, { dialog: "0".repeat(12), option: "Yes, add it" })).status).toBe(409);
    expect((await call("POST", `/api/items/${id}/screen/answer`, { dialog: shown.json.dialog.id, option: "Yes, add everything" })).status).toBe(409);
    expect(runner.of("pressKey")).toEqual([]);

    const chosen = await call("POST", `/api/items/${id}/screen/answer`, { dialog: shown.json.dialog.id, option: "Yes, add it" });
    expect(chosen.json).toEqual({ ok: true });
    expect(runner.of("pressKey").map((c) => c.args)).toEqual([
      [`${id}-plan`, "Down"],
      [`${id}-plan`, "Enter"],
    ]);
    expect((await call("GET", `/api/items/${id}/screen`)).json).toEqual({ dialog: null });
  });

  it("gives the Lavish page the worker has open, only for a worker that is running", async () => {
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    expect((await call("GET", `/api/items/${id}/board`)).status).toBe(409); // nothing running yet
    await call("POST", `/api/items/${id}/start`);
    expect((await call("GET", `/api/items/${id}/board`)).json).toEqual({ board: null });

    runner.boardOpen = { url: "http://127.0.0.1:4387/session/0bd6e5b739cdc365", page: "plan.html" };
    expect((await call("GET", `/api/items/${id}/board`)).json).toEqual({ board: { url: "http://127.0.0.1:4387/session/0bd6e5b739cdc365", page: "plan.html" } });
    expect(runner.of("board").at(-1)?.args).toEqual([`${id}-plan`]);
  });

  it("starts the plan over with a new scout, and only while the plan is being worked on", async () => {
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    expect((await call("POST", `/api/items/${id}/plan/restart`)).status).toBe(409); // not started yet
    await call("POST", `/api/items/${id}/start`);
    expect(runner.of("dispatch")).toHaveLength(1);

    // A new scout has to be startable first: with the preflight failing, the old one is left alone.
    const refused = await call("POST", `/api/items/${id}/plan/restart`);
    expect(refused.json.code).toBe("missions-unavailable");
    expect(refused.json.error).toContain("tmux not found");
    expect(runner.of("retire")).toEqual([]);

    runner.ready = true;
    const restarted = await call("POST", `/api/items/${id}/plan/restart`);
    expect(restarted.status).toBe(200);
    expect(restarted.json.state.stages.plan).toMatchObject({ status: "running", task: `${id}-plan` });
    expect(runner.of("retire").map((c) => c.args)).toEqual([[`${id}-plan`]]);
    expect(runner.of("dispatch")).toHaveLength(2);

    await pipeline.handleRecords([rec({ event: "task.status", task: `${id}-plan`, state: "done", key: null, text: " " })]);
    expect((await call("POST", `/api/items/${id}/plan/restart`)).status).toBe(409); // the plan is done
    expect(runner.of("retire")).toHaveLength(1);
  });

  it("refuses to start a real worker until the user has said yes, through the real runner", async () => {
    // No fake runner: the default firstmate runner, with the default harness (claude) and no consent given.
    const real = createApp({ home, token: TOKEN, allowedHosts: [HOST], globalSkillsDir: path.join(base, "skills") });
    const id = (await call("POST", "/api/items", NEW, true, real)).json.item.id as string;
    const refused = await call("POST", `/api/items/${id}/start`, undefined, true, real);
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe("missions-not-confirmed");
    expect(refused.json.error).toContain("Review and enable on the Pipeline page");
    expect((await call("GET", `/api/items/${id}`, undefined, true, real)).json.state.stages.plan.status).toBe("pending");
  });
});

describe("restarting a worker whose terminal is gone", () => {
  const GONE = { target: "firstmate:fm-x", exists: false, status: "absent" };
  const row = (task: string, endpoint: unknown, worktree: string): FleetSnapshot["tasks"][number] =>
    ({ id: task, kind: "ship", endpoint, paths: { worktree: { path: worktree, present: true } } }) as FleetSnapshot["tasks"][number];
  const git = (cwd: string, ...args: string[]) => sh("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-C", cwd, ...args]);

  /** An item whose build worker is running in a real checkout that has uncommitted work in it, and whose terminal the fleet says is gone. */
  async function stuck() {
    runner.ready = true;
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    await call("POST", `/api/items/${id}/start`);
    await pipeline.handleRecords([rec({ event: "task.status", task: `${id}-plan`, state: "done", key: null, text: " " })]);
    await call("POST", `/api/items/${id}/approve`, { stage: "build" });
    const task = `${id}-build`;
    const clone = path.join(base, "fm-clone");
    await mkdir(clone);
    await git(clone, "init", "-q", "-b", "main");
    await writeFile(path.join(clone, "a.txt"), "alpha\n");
    await git(clone, "add", "-A");
    await git(clone, "commit", "-q", "-m", "first");
    const worktree = path.join(base, "slot");
    await git(clone, "worktree", "add", "-q", "-b", `fm/${task}`, worktree);
    await writeFile(path.join(worktree, "a.txt"), "alpha, edited\n");
    await writeFile(path.join(worktree, "new.txt"), "brand new\n");
    runner.snapshotRows = [row(task, GONE, worktree)];
    await pipeline.reconcile();
    return { id, task, clone, worktree };
  }

  it("shows the lost worker on the board and in the item, and starts a new one after saving its work", async () => {
    const { id, task, clone, worktree } = await stuck();
    const list = (await call("GET", "/api/items")).json.items;
    expect(list[0].attention).toEqual({ level: "problem", kind: "worker-lost", stage: "build", label: "Worker is gone" });
    const shown = (await call("GET", `/api/items/${id}`)).json;
    expect(shown.lost).toEqual({ stage: "build", task, worktree, restartable: true });
    expect(shown.state.stages.build.status).toBe("running");

    const restarted = await call("POST", `/api/items/${id}/worker/restart`);
    expect(restarted.status).toBe(200);
    expect(restarted.json.lost).toBeNull();
    expect(restarted.json.state.stages.build).toMatchObject({ status: "running", task });
    expect(runner.of("retire").map((c) => c.args)).toEqual([[task]]);
    expect(runner.of("dispatch")).toHaveLength(3); // the scout, the worker, and its replacement
    expect((await sh("git", ["-C", clone, "show", `refs/backup/${task}:new.txt`])).stdout.trim()).toBe("brand new");
    expect(restarted.json.events.filter((e: { type: string }) => e.type === "note").at(-1).text).toContain(`refs/backup/${task}`);
    expect((await call("GET", "/api/items")).json.items[0].attention).toBeNull();

    // The new worker is there, so a second click has nothing to restart and stops nothing.
    runner.snapshotRows = [row(task, { ...GONE, exists: true }, worktree)];
    const again = await call("POST", `/api/items/${id}/worker/restart`);
    expect(again.status).toBe(409);
    expect(again.json.code).toBe("pipeline-invalid");
    expect(runner.of("retire")).toHaveLength(1);
  });

  it("does not restart a gate worker, and says why", async () => {
    const { id, task } = await stuck();
    await pipeline.handleRecords([rec({ event: "task.status", task, state: "done", key: null, text: " finished" })]);
    await pipeline.reconcile();
    expect((await call("GET", "/api/items")).json.items[0].attention).toMatchObject({ kind: "gate-lost", label: "Gate worker is gone" });
    expect((await call("GET", `/api/items/${id}`)).json.lost).toMatchObject({ stage: "gate", restartable: false });
    const refused = await call("POST", `/api/items/${id}/worker/restart`);
    expect(refused.status).toBe(409);
    expect(refused.json.error).toContain("already finished and committed");
    expect(runner.of("retire")).toEqual([]);
  });

  it("answers 404 for an item that does not exist and 409 when no worker is gone", async () => {
    expect((await call("POST", "/api/items/w-00000000/worker/restart")).status).toBe(404);
    runner.ready = true;
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    await call("POST", `/api/items/${id}/start`);
    expect((await call("POST", `/api/items/${id}/worker/restart`)).status).toBe(409);
    expect(runner.of("retire")).toEqual([]);
  });
});

describe("missions API", () => {
  it("reports preflight checks, settings and the supervisor", async () => {
    const res = await call("GET", "/api/missions");
    expect(res.status).toBe(200);
    expect(res.json.checks[0]).toMatchObject({ id: "tmux", ok: false });
    expect(res.json.settings).toEqual({ harness: "claude", real_workers_confirmed: false, permission_mode: "auto", supervision: "factory" });
    expect(res.json.supervisor).toBeNull();
  });

  it("records the acknowledgement for real workers, and only for an explicit yes", async () => {
    expect((await call("POST", "/api/missions/confirm", {})).status).toBe(400);
    expect((await call("POST", "/api/missions/confirm", { acknowledge: false })).status).toBe(400);
    expect((await call("POST", "/api/missions/confirm", { acknowledge: true, extra: 1 })).status).toBe(400);

    const ok = await call("POST", "/api/missions/confirm", { acknowledge: true });
    expect(ok.json.settings).toEqual({ harness: "claude", real_workers_confirmed: true, permission_mode: "auto", supervision: "factory" });
    expect(await readFile(home.resolve("config", "settings.yaml"), "utf8")).toContain("real_workers_confirmed: true");

    const risky = await call("POST", "/api/missions/confirm", { acknowledge: true, permission_mode: "skip-permissions" });
    expect(risky.json.settings.permission_mode).toBe("skip-permissions");
    // The harness itself is never settable over the API.
    expect((await call("POST", "/api/missions/confirm", { acknowledge: true, harness: "rm -rf /" })).status).toBe(400);
    expect((await call("GET", "/api/missions")).json.settings.harness).toBe("claude");
  });
});

describe("gate readiness API", () => {
  // Git's settings come from a file the test controls, so the checks do not depend on the machine running them.
  async function gitconfig(text: string) {
    const file = path.join(base, "gitconfig");
    await writeFile(file, text);
    vi.stubEnv("GIT_CONFIG_GLOBAL", file);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  }
  const IDENTITY = "[user]\n\tname = Test\n\temail = test@example.invalid\n";

  beforeEach(() => gitconfig(IDENTITY));
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function repo(origin: string | null, push = true) {
    const checkout = path.join(base, "checkout");
    await mkdir(checkout, { recursive: true });
    await sh("git", ["-C", checkout, "init", "-q", "-b", "main"]);
    await writeFile(path.join(checkout, "a.txt"), "a");
    await sh("git", ["-C", checkout, "add", "."]);
    await sh("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init"]);
    if (origin) {
      await sh("git", ["-C", checkout, "remote", "add", "origin", origin]);
      if (push) await sh("git", ["-C", checkout, "push", "-q", "origin", "main"]);
    }
    await setLocalPath(home, "acme-web", checkout);
    return checkout;
  }

  it("passes for an absolute origin that already has the default branch", async () => {
    const bare = path.join(base, "origin.git");
    await sh("git", ["init", "-q", "--bare", "-b", "main", bare]);
    await repo(bare);
    const res = await call("GET", "/api/projects/acme-web/gate");
    expect(res.status).toBe(200);
    expect(res.json.ready).toBe(true);
    const byId = Object.fromEntries(res.json.checks.map((c: any) => [c.id, c.status]));
    expect(byId).toEqual({
      "origin-absolute": "pass",
      "default-branch-on-origin": "pass",
      "trusted-config": "warn",
      "committer-identity": "pass",
      "push-credentials": "pass",
      "gate-installed": "warn",
    });
    // In the user's own checkout the gate is not expected to be installed: the factory does that in its own clone.
    expect(res.json.checks.find((c: any) => c.id === "gate-installed").detail).toContain("its own clone");
  });

  it("fails when git has no committer identity, because the gate's rebase step needs one", async () => {
    const bare = path.join(base, "origin.git");
    await sh("git", ["init", "-q", "--bare", "-b", "main", bare]);
    await repo(bare);
    await gitconfig("");
    const res = await call("GET", "/api/projects/acme-web/gate");
    expect(res.json.ready).toBe(false);
    expect(res.json.checks.find((c: any) => c.id === "committer-identity")).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("committer name and email"),
    });
    expect(res.json.checks.find((c: any) => c.id === "committer-identity").fix).toBe("set-identity");
    // The detail names the commands that fix it, between backticks, so a screen can show them as code.
    expect(res.json.checks.find((c: any) => c.id === "committer-identity").detail).toContain("`git config --global user.name \"Your Name\"`");
  });

  it("warns, without blocking, when an https origin has no credential helper", async () => {
    const checkout = await repo(null);
    await sh("git", ["-C", checkout, "remote", "add", "origin", "https://127.0.0.1:1/acme/web.git"]); // refuses connections at once
    let res = await call("GET", "/api/projects/acme-web/gate");
    expect(res.json.checks.find((c: any) => c.id === "push-credentials")).toMatchObject({ status: "warn", detail: expect.stringContaining("no credential helper") });
    expect(res.json.checks.find((c: any) => c.id === "push-credentials").detail).toContain("`gh auth setup-git`");
    // The GitHub CLI can only set sign-in up for github.com, and this address is not.
    expect(res.json.checks.find((c: any) => c.id === "push-credentials").fix).toBeUndefined();
    expect(res.json.checks.find((c: any) => c.id === "origin-absolute").status).toBe("pass");

    await gitconfig(`${IDENTITY}[credential "https://127.0.0.1:1"]\n\thelper = !true\n`);
    res = await call("GET", "/api/projects/acme-web/gate");
    expect(res.json.checks.find((c: any) => c.id === "push-credentials").status).toBe("pass");
  });

  it("offers the GitHub sign-in step for an https github.com origin with no helper, and offers no push when origin cannot be reached", async () => {
    const checkout = await repo(null);
    await sh("git", ["-C", checkout, "remote", "add", "origin", "https://github.com/acme/web.git"]);
    // A proxy that refuses at once, so looking at github.com goes nowhere and takes no time.
    await sh("git", ["-C", checkout, "config", "http.proxy", "http://127.0.0.1:1"]);
    const res = await call("GET", "/api/projects/acme-web/gate");
    const check = (id: string) => res.json.checks.find((c: any) => c.id === id);
    expect(check("push-credentials")).toMatchObject({ status: "warn", fix: "setup-credentials" });
    expect(check("default-branch-on-origin")).toMatchObject({ status: "fail", detail: expect.stringContaining("Could not reach origin") });
    // It cannot be said that the branch is missing when origin was not reached, so pushing it is not offered.
    expect(check("default-branch-on-origin").fix).toBeUndefined();
  });

  it("looks at the factory's own clone once it exists, which is where the gate is set up", async () => {
    const bare = path.join(base, "origin.git");
    await sh("git", ["init", "-q", "--bare", "-b", "main", bare]);
    await repo(bare);
    const clone = projectCloneDir(home, "acme-web");
    await mkdir(path.dirname(clone), { recursive: true });
    await sh("git", ["clone", "-q", bare, clone]);

    let res = await call("GET", "/api/projects/acme-web/gate");
    expect(res.json.checks.find((c: any) => c.id === "gate-installed").detail).toContain("has not set the gate up in its clone");
    await sh("git", ["-C", clone, "remote", "add", "no-mistakes", path.join(base, "gate.git")]);
    res = await call("GET", "/api/projects/acme-web/gate");
    expect(res.json.checks.find((c: any) => c.id === "gate-installed").status).toBe("pass");
  });

  it("fails, saying why, when origin is relative or has no default branch", async () => {
    const bare = path.join(base, "origin.git");
    await sh("git", ["init", "-q", "--bare", "-b", "main", bare]);
    await repo(bare, false);
    const empty = await call("GET", "/api/projects/acme-web/gate");
    expect(empty.json.ready).toBe(false);
    expect(empty.json.checks.find((c: any) => c.id === "default-branch-on-origin").detail).toContain("no main branch yet. Push it first with `git push -u origin main`");
    expect(empty.json.checks.find((c: any) => c.id === "default-branch-on-origin").fix).toBe("push-branch");
    // A relative origin is for the person to decide about, so nothing is offered.
    expect(empty.json.checks.every((c: any) => c.id === "default-branch-on-origin" || c.id === "committer-identity" || c.fix === undefined)).toBe(true);

    const checkout = path.join(base, "checkout");
    await sh("git", ["-C", checkout, "remote", "set-url", "origin", "../origin.git"]);
    const relative = await call("GET", "/api/projects/acme-web/gate");
    expect(relative.json.ready).toBe(false);
    expect(relative.json.checks.find((c: any) => c.id === "origin-absolute").detail).toContain("relative path");
    expect(relative.json.checks.find((c: any) => c.id === "origin-absolute").detail).toContain("`git remote set-url origin <absolute address>`");
    expect(relative.json.checks.find((c: any) => c.id === "origin-absolute").fix).toBeUndefined();
  });

  it("fails without an origin, and rejects unknown projects and projects without a checkout", async () => {
    await repo(null);
    const none = await call("GET", "/api/projects/acme-web/gate");
    expect(none.json.checks.find((c: any) => c.id === "origin-absolute").status).toBe("fail");
    expect(none.json.checks.find((c: any) => c.id === "origin-absolute").detail).toContain("`git remote add origin <address of the repository on GitHub>`");
    expect(none.json.checks.find((c: any) => c.id === "origin-absolute").fix).toBe("create-repo");
    expect((await call("GET", "/api/projects/nope/gate")).json.code).toBe("project-invalid");

    await saveProject(home, { name: "nocheckout", remote: "r" });
    expect((await call("GET", "/api/projects/nocheckout/gate")).json.error).toContain("no checkout");
  });

  it("lists checkouts with the projects", async () => {
    const res = await call("GET", "/api/projects");
    expect(res.json.checkouts).toEqual({ "acme-web": path.join(base, "code") });
  });
});

describe("gate API", () => {
  const VIEW = { available: false, reason: "stand-in view", run: null, rounds: [], rounds_step: null, log: null, decision: null } satisfies GateView;

  function withGate(gate: Partial<GateService>) {
    return createApp({ home, token: TOKEN, allowedHosts: [HOST], runner, pipeline, gate: gate as GateService, supervisorStatus: () => null });
  }

  it("returns the item's gate view", async () => {
    const seen: string[] = [];
    const gateApp = withGate({
      async view(id: string) {
        seen.push(id);
        return VIEW;
      },
    });
    const res = await call("GET", "/api/items/w-0a1b2c3d/gate", undefined, true, gateApp);
    expect(res.status).toBe(200);
    expect(res.json).toEqual(VIEW);
    expect(seen).toEqual(["w-0a1b2c3d"]);
  });

  it("answers an item whose gate has not started with a reason, not an error", async () => {
    const item = (await call("POST", "/api/items", NEW)).json.item;
    const res = await call("GET", `/api/items/${item.id}/gate`);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ available: false, reason: "The gate has not started yet", run: null, decision: null });
    expect((await call("GET", "/api/items/w-00000000/gate")).status).toBe(404);
  });

  it("passes a valid decision on and refuses a malformed one before it reaches the service", async () => {
    const decisions: unknown[] = [];
    const gateApp = withGate({
      async decide(id: string, input: unknown) {
        decisions.push([id, input]);
        return VIEW;
      },
    });
    const post = (b: unknown) => call("POST", "/api/items/w-0a1b2c3d/gate/decision", b, true, gateApp);

    expect((await post({ action: "approve" })).status).toBe(200);
    expect((await post({ action: "fix", findings: ["a"], ignore: ["b"] })).status).toBe(200);
    expect(decisions).toEqual([
      ["w-0a1b2c3d", { action: "approve" }],
      ["w-0a1b2c3d", { action: "fix", findings: ["a"], ignore: ["b"] }],
    ]);

    for (const bad of [{ action: "skip" }, { action: "fix", findings: [] }, { action: "approve", accept_unreviewed: "yes" }, { findings: ["a"] }]) {
      expect((await post(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(decisions).toHaveLength(2);
  });

  it("reads whether a lost gate can be gone on from, and goes on from the pull request it opened", async () => {
    const asked: string[] = [];
    const CONTINUATION = { available: true, reason: null, pr: PR, state: "merged", branch: "fm/w-0a1b2c3d-build" };
    const gateApp = withGate({
      continuation: (async (id: string) => {
        asked.push(`read ${id}`);
        return CONTINUATION;
      }) as unknown as GateService["continuation"],
      continueFromPullRequest: (async (id: string) => {
        asked.push(`continue ${id}`);
        return { state: { current: null } };
      }) as unknown as GateService["continueFromPullRequest"],
    });
    const read = await call("GET", "/api/items/w-0a1b2c3d/gate/continue", undefined, true, gateApp);
    expect(read.status).toBe(200);
    expect(read.json).toEqual(CONTINUATION);
    const done = await call("POST", "/api/items/w-0a1b2c3d/gate/continue", undefined, true, gateApp);
    expect(done.status).toBe(200);
    expect(done.json).toEqual({ state: { current: null } });
    // Reading changes nothing: only the POST goes on.
    expect(asked).toEqual(["read w-0a1b2c3d", "continue w-0a1b2c3d"]);

    // What cannot be continued from is a conflict the screen can show, and a missing item is a 404.
    const refusing = (err: Error) => withGate({ continueFromPullRequest: (async () => Promise.reject(err)) as unknown as GateService["continueFromPullRequest"] });
    const no = await call("POST", "/api/items/w-0a1b2c3d/gate/continue", undefined, true, refusing(new FactoryError("pipeline-invalid", "The pull request is a draft")));
    expect(no.status).toBe(409);
    expect(no.json).toMatchObject({ code: "pipeline-invalid", error: "The pull request is a draft" });
    expect((await call("POST", "/api/items/w-0a1b2c3d/gate/continue", undefined, true, refusing(new FactoryError("item-not-found", "No such item")))).status).toBe(404);
  });

  it("goes on from a merged pull request through the real services, and leaves nothing to restart", async () => {
    // The real pipeline and gate, with GitHub and the gate's run stood in for: only the HTTP layer and the services between are exercised.
    runner.ready = true;
    const id = (await call("POST", "/api/items", NEW)).json.item.id as string;
    await call("POST", `/api/items/${id}/start`);
    await pipeline.handleRecords([rec({ event: "task.status", task: `${id}-plan`, state: "done", key: null, text: " " })]);
    await call("POST", `/api/items/${id}/approve`, { stage: "build" });
    const task = `${id}-build`;
    await pipeline.handleRecords([rec({ event: "task.status", task, state: "done", key: null, text: " build finished" })]);
    runner.snapshotRows = [{ id: task, kind: "ship", branch: `fm/${task}`, endpoint: { exists: false } } as FleetSnapshot["tasks"][number]];
    await pipeline.reconcile();
    expect((await call("GET", "/api/items")).json.items[0].attention).toMatchObject({ kind: "gate-lost" });

    const merged = await pipeline.continueLostGate(id, { pr: PR, merged: true, branch: `fm/${task}` });
    expect(merged.state.current).toBeNull();
    const after = (await call("GET", "/api/items")).json.items[0];
    expect(after.attention).toBeNull();
    expect(after.stages.merge.status).toBe("done");
  });

  it("maps the gate's errors to statuses a client can act on", async () => {
    const failing = (err: Error) => withGate({ decide: (async () => Promise.reject(err)) as GateService["decide"], view: (async () => Promise.reject(err)) as GateService["view"] });
    const url = "/api/items/w-0a1b2c3d/gate/decision";
    const cases: [FactoryError, number][] = [
      [new FactoryError("pipeline-invalid", "No gate decision is waiting"), 409],
      [new FactoryError("gate-unavailable", "The no-mistakes daemon is not running"), 503],
      [new FactoryError("gate-failed", "no-mistakes printed nothing"), 502],
    ];
    for (const [err, status] of cases) {
      const res = await call("POST", url, { action: "approve" }, true, failing(err));
      expect(res.status, err.code).toBe(status);
      expect(res.json).toMatchObject({ code: err.code, error: err.message });
    }
  });
});

describe("the plan page of an item", () => {
  const LOCAL = "http://127.0.0.1:4387/session/0bd6e5b739cdc365";

  /** A real executable standing in for lavish-axi: it prints what the real one prints. */
  async function lavish(output: string, exit = 0) {
    const bin = path.join(base, "lavish-axi");
    await writeFile(bin, `#!/bin/sh\ncat <<'EOF'\n${output}\nEOF\nexit ${exit}\n`);
    await chmod(bin, 0o755);
    return bin;
  }
  async function appWith(bin: string) {
    const p = new PipelineService({ home, runner, globalSkillsDir: path.join(base, "skills"), lavish: { bin } });
    return createApp({ home, token: TOKEN, allowedHosts: [HOST], runner, pipeline: p, supervisorStatus: () => null });
  }
  async function newItem() {
    return (await call("POST", "/api/items", NEW)).json.item.id as string;
  }
  async function writePage(id: string, name = "plan.html") {
    const dir = path.join(firstmateHome(home), "data", `${id}-plan`);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, name), "<p>plan</p>");
  }

  it("says there is no page until the scout wrote one, and a report alone is not a page", async () => {
    const id = await newItem();
    expect((await call("GET", `/api/items/${id}/plan/page`)).json).toEqual({ exists: false, file: null });
    await writePage(id, "report.md");
    expect((await call("GET", `/api/items/${id}/plan/page`)).json).toEqual({ exists: false, file: null });
    await writePage(id);
    expect((await call("GET", `/api/items/${id}/plan/page`)).json).toEqual({ exists: true, file: "plan.html" });
  });

  it("answers 404 for an item that does not exist and refuses to open when there is no page", async () => {
    expect((await call("GET", "/api/items/w-00000000/plan/page")).status).toBe(404);
    const id = await newItem();
    const a = await appWith(await lavish(`session:\n  url: "${LOCAL}"\n  status: opened`));
    const res = await call("POST", `/api/items/${id}/plan/page/open`, undefined, true, a);
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/no page/);
  });

  it("starts the session and returns Lavish's own local address", async () => {
    const id = await newItem();
    await writePage(id);
    const a = await appWith(await lavish(`session:\n  url: "${LOCAL}"\n  status: opened`));
    const res = await call("POST", `/api/items/${id}/plan/page/open`, undefined, true, a);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ url: LOCAL });
  });

  it("passes on the refusal when the person ended the session, and returns no address", async () => {
    const id = await newItem();
    await writePage(id);
    const a = await appWith(await lavish(`session:\n  url: "${LOCAL}"\n  status: user-ended\nnext_step: "The user explicitly ended this session, so it did not reopen it."`));
    const res = await call("POST", `/api/items/${id}/plan/page/open`, undefined, true, a);
    expect(res.status).toBe(409);
    expect(res.json.error).toContain("did not reopen it");
    expect(res.json.url).toBeUndefined();
  });

  it("refuses an address that is not a local session, and reports a tool that fails", async () => {
    const id = await newItem();
    await writePage(id);
    const evil = await appWith(await lavish(`session:\n  url: "http://evil.example/session/0bd6e5b739cdc365"\n  status: opened`));
    const bad = await call("POST", `/api/items/${id}/plan/page/open`, undefined, true, evil);
    expect(bad.status).toBe(409);
    expect(JSON.stringify(bad.json)).not.toContain("evil.example");
    const broken = await appWith(path.join(base, "no-such-lavish"));
    expect((await call("POST", `/api/items/${id}/plan/page/open`, undefined, true, broken)).status).toBe(502);
  });
});
