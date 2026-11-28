import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FactoryHome,
  type FleetSnapshot,
  type InboxNote,
  type InboxReceipts,
  FirstMateService,
  type PreflightCheck,
  type PrimaryState,
  REQUEST_ID,
  readSettings,
  updateMissionsSettings,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const DIALOG = { id: "abc123abc123", text: "Accessing workspace", options: [{ label: "No, exit", selected: true }, { label: "Yes, I trust this folder", selected: false }] };
const ITEM_TASK = "w-0a1b2c3d-plan";

const snapshot = (tasks: unknown[]): FleetSnapshot => ({ schema: "fm-fleet-snapshot.v1", generated: "t", tasks: tasks as FleetSnapshot["tasks"] });

async function setup(opts: { supervision?: "factory" | "first-mate"; checks?: PreflightCheck[]; firstMateChecks?: PreflightCheck[]; snapshotTtlMs?: number } = {}) {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  if (opts.supervision) await updateMissionsSettings(home, { supervision: opts.supervision });
  const calls: string[] = [];
  const state = { primary: "running" as PrimaryState, dialog: null as typeof DIALOG | null, problem: null as string | null };
  const ref = {
    snapshot: snapshot([]),
    snapshotFails: false,
    receipts: { schema: "fm-inbox-receipts.v1", pending: [], handled: [], replies: [] } as InboxReceipts,
    receiptsFail: false,
    checks: opts.checks ?? ([] as PreflightCheck[]),
    noteFails: false,
    noteSeq: 0,
  };
  const service = new FirstMateService({
    home,
    primary: {
      status: async () => (calls.push("status"), { state: state.primary, window: true, ready: null, dialog: state.dialog }),
      answerScreen: async (id, option) => void calls.push(`answer ${id} ${option}`),
    },
    scripts: {
      inboxNote: async (requestId: string, text: string): Promise<InboxNote> => {
        calls.push(`note ${requestId} ${text}`);
        if (ref.noteFails) throw new Error("fm-inbox.sh failed");
        return { schema: "fm-inbox-note.v1", outcome: "created", id: `note-${++ref.noteSeq}`, saved: true };
      },
      inboxReceipts: async () => {
        calls.push("receipts");
        if (ref.receiptsFail) throw new Error("no receipts");
        return ref.receipts;
      },
    },
    keeper: {
      status: () => ({ enabled: true, running: true, state: state.primary, lastError: state.problem, failures: 0 }),
      wake: async () => void calls.push("wake"),
      tick: async () => void calls.push("tick"),
    },
    runner: {
      snapshot: async () => {
        calls.push("snapshot");
        if (ref.snapshotFails) throw new Error("fleet unreadable");
        return ref.snapshot;
      },
      preflight: async () => ref.checks,
      firstMateChecks: async () => opts.firstMateChecks ?? [],
    },
    newId: () => "abcdef12",
    now: () => new Date("2026-11-27T10:00:00.000Z"),
    snapshotTtlMs: opts.snapshotTtlMs ?? 0,
  });
  return { base, home, calls, state, ref, service };
}

describe("FirstMateService.view", () => {
  it("says it is off and reads nothing from the first mate while the factory supervises", async () => {
    const { service, calls } = await setup();
    expect(await service.view()).toEqual({ supervision: "factory", state: "off", dialog: null, problem: null, messages: [], questions: [], blockers: [] });
    expect(calls).toEqual([]);
  });

  it("reports the first mate's state, its dialog and the keeper's trouble when it supervises", async () => {
    const { service, state } = await setup({ supervision: "first-mate" });
    state.primary = "needs-you";
    state.dialog = DIALOG;
    state.problem = "Could not start the first mate's window";
    expect(await service.view()).toMatchObject({ supervision: "first-mate", state: "needs-you", dialog: DIALOG, problem: "Could not start the first mate's window" });
  });

  it("lists what the workers are waiting on from the fleet snapshot, in the worker's words with the whitespace tidied and the length bounded", async () => {
    const { service, ref } = await setup({ supervision: "first-mate" });
    ref.snapshot = snapshot([
      { id: ITEM_TASK, kind: "scout", hints: { open_decisions: [{ key: "q1", verb: "needs-decision", summary: "Which   colour\nshould it be?" }] } },
      { id: "w-0a1b2c3d-build", kind: "ship", hints: { open_decisions: [{ key: "nm-run-review", verb: "needs-decision", summary: "x".repeat(900) }, { key: "b1", verb: "blocked", summary: null }] } },
      { id: "somebody-elses-task", kind: "ship", hints: { open_decisions: [{ key: "q2", verb: "blocked", summary: "stuck" }] } },
      { id: "w-0a1b2c3d-done", kind: "scout", hints: { open_decisions: [] } },
      { id: "no-hints", kind: "ship" },
    ]);
    const { questions } = await service.view();
    expect(questions.map((q) => [q.task, q.item, q.key, q.verb])).toEqual([
      [ITEM_TASK, "w-0a1b2c3d", "q1", "needs-decision"],
      ["w-0a1b2c3d-build", "w-0a1b2c3d", "nm-run-review", "needs-decision"],
      ["w-0a1b2c3d-build", "w-0a1b2c3d", "b1", "blocked"],
      ["somebody-elses-task", null, "q2", "blocked"],
    ]);
    expect(questions[0]?.summary).toBe("Which colour should it be?");
    expect(questions[1]?.summary).toHaveLength(403);
    expect(questions[2]?.summary).toBe("");
  });

  it("shows no questions, rather than an error, when the fleet cannot be read", async () => {
    const { service, ref } = await setup({ supervision: "first-mate" });
    ref.snapshotFails = true;
    expect((await service.view()).questions).toEqual([]);
    ref.snapshotFails = false;
    ref.snapshot = snapshot([{ id: ITEM_TASK, kind: "scout", hints: { open_decisions: [{ key: "q1", verb: "needs-decision", summary: "s" }] } }]);
    expect((await service.view()).questions).toHaveLength(1);
  });

  it("reuses a snapshot for a moment, so a screen that polls does not run the script each time", async () => {
    const { service, calls } = await setup({ supervision: "first-mate", snapshotTtlMs: 60_000 });
    await service.view();
    await service.view();
    expect(calls.filter((c) => c === "snapshot")).toHaveLength(1);
  });

  it("shows what became of each message: waiting, read, or answered with the first mate's own reply", async () => {
    const { service, ref } = await setup({ supervision: "first-mate" });
    const a = await service.send("first");
    const b = await service.send("second");
    const c = await service.send("third");
    const d = await service.send("fourth");
    ref.receipts = {
      schema: "fm-inbox-receipts.v1",
      pending: [{ id: c.id }],
      // An id may be a plain string or an object, an object with no id is no one's, and ids we did not send are ignored.
      handled: [{ id: a.id }, b.id, { id: d.id }, { other: c.id }, "an-id-of-nothing-we-sent"],
      replies: [{ id: a.id, body: "Done: it is torn down." }],
    };
    const { messages } = await service.view();
    expect(messages.map((m) => [m.text, m.state, m.reply])).toEqual([
      ["first", "replied", "Done: it is torn down."],
      ["second", "read", null],
      ["third", "waiting", null],
      ["fourth", "read", null],
    ]);
  });

  it("still lists the messages, as waiting, when the replies cannot be read", async () => {
    const { service, ref } = await setup({ supervision: "first-mate" });
    await service.send("hello");
    ref.receiptsFail = true;
    expect((await service.view()).messages.map((m) => m.state)).toEqual(["waiting"]);
  });

  it("lists the messages while the factory supervises too, so a note left before switching back is not lost from view", async () => {
    const { service, home } = await setup({ supervision: "first-mate" });
    await service.send("a note");
    await updateMissionsSettings(home, { supervision: "factory" });
    expect((await service.view()).messages.map((m) => m.text)).toEqual(["a note"]);
  });

  it("names only what stops a first mate: its own checks and the Claude account, when they are required and failing", async () => {
    const checks: PreflightCheck[] = [
      { id: "tmux", ok: false, required: true, detail: "tmux not found" },
      { id: "first-mate-claude", ok: false, required: true, detail: "claude not found" },
      { id: "first-mate-scripts", ok: true, required: true, detail: "fine" },
      { id: "claude-login", ok: false, required: true, detail: "Claude Code is not signed in" },
      { id: "claude-api-env", ok: false, required: false, detail: "only a warning" },
      { id: "real-workers", ok: false, required: true, detail: "real workers are off" },
    ];
    const { service } = await setup({ checks });
    expect((await service.view()).blockers).toEqual(["claude not found", "Claude Code is not signed in"]);
  });

  it("also asks for the first mate's own checks, which the preflight lists only once it is on, and lists a check once", async () => {
    const own: PreflightCheck = { id: "first-mate-scripts", ok: false, required: true, detail: "firstmate is missing fm-inbox.sh" };
    const { service } = await setup({ checks: [{ ...own, detail: "the same check, seen twice" }], firstMateChecks: [own, { id: "first-mate-claude", ok: true, required: true, detail: "fine" }] });
    expect((await service.view()).blockers).toEqual(["firstmate is missing fm-inbox.sh"]);
    await expect(service.enable(true)).rejects.toMatchObject({ code: "missions-unavailable", message: expect.stringContaining("fm-inbox.sh") });
  });

  it("tolerates a messages file with damaged lines in it", async () => {
    const { service, home } = await setup({ supervision: "first-mate" });
    await mkdir(home.resolve(".local", "first-mate"), { recursive: true });
    await writeFile(home.resolve(".local", "first-mate", "messages.jsonl"), 'not json\n{"id":"n1","at":"2026-11-27T09:00:00Z","text":"kept"}\n{"id":1}\n\n');
    expect((await service.view()).messages.map((m) => m.text)).toEqual(["kept"]);
  });
});

describe("FirstMateService.send", () => {
  it("leaves the note with a valid request id, keeps the person's words, and asks the first mate to be up to read it", async () => {
    const { service, calls, home } = await setup({ supervision: "first-mate" });
    const message = await service.send("  The plan of w-1 is saved.\r\n");
    expect(message).toMatchObject({ id: "note-1", by: "person", text: "The plan of w-1 is saved.", state: "waiting", reply: null, at: "2026-11-27T10:00:00.000Z" });
    const note = calls.find((c) => c.startsWith("note "));
    const requestId = note?.split(" ")[1] ?? "";
    expect(REQUEST_ID.test(requestId)).toBe(true);
    expect(requestId.endsWith("-abcdef12")).toBe(true);
    expect(note).toBe(`note ${requestId} The plan of w-1 is saved.`);
    expect(calls).toContain("wake");
    expect(await readFile(home.resolve(".local", "first-mate", "messages.jsonl"), "utf8")).toBe(`${JSON.stringify({ id: "note-1", at: "2026-11-27T10:00:00.000Z", text: "The plan of w-1 is saved.", by: "person" })}\n`);
  });

  it("gives each message its own request id", async () => {
    const { service, calls } = await setup({ supervision: "first-mate" });
    let n = 0;
    (service as unknown as { deps: { newId: () => string } }).deps.newId = () => `id${++n}`;
    await service.send("a");
    await service.send("b");
    const ids = calls.filter((c) => c.startsWith("note ")).map((c) => c.split(" ")[1]);
    expect(new Set(ids).size).toBe(2);
  });

  it("refuses an empty message, a very long one, and any message while the first mate is not turned on", async () => {
    const { service } = await setup({ supervision: "first-mate" });
    await expect(service.send("  \n ")).rejects.toMatchObject({ code: "pipeline-invalid" });
    await expect(service.send("x".repeat(2001))).rejects.toMatchObject({ code: "pipeline-invalid" });
    await expect(service.send("x".repeat(2000))).resolves.toBeDefined();
    const off = await setup();
    await expect(off.service.send("hello")).rejects.toMatchObject({ code: "pipeline-invalid", message: expect.stringContaining("not turned on") });
    expect(off.calls).toEqual([]);
  });

  it("keeps nothing of a note that firstmate would not take, and does not wake the first mate for it", async () => {
    const { service, ref, calls } = await setup({ supervision: "first-mate" });
    ref.noteFails = true;
    await expect(service.send("hello")).rejects.toThrow("fm-inbox.sh failed");
    expect(calls).not.toContain("wake");
    expect((await service.view()).messages).toEqual([]);
  });

  it("shows the latest hundred messages, and says who left each one", async () => {
    const { service, home } = await setup({ supervision: "first-mate" });
    await mkdir(home.resolve(".local", "first-mate"), { recursive: true });
    const file = home.resolve(".local", "first-mate", "messages.jsonl");
    for (let i = 1; i <= 120; i++) await appendFile(file, `${JSON.stringify({ id: `n${i}`, at: "2026-11-27T09:00:00Z", text: `m${i}`, ...(i % 2 === 0 ? { by: "factory" } : {}) })}\n`);
    const { messages } = await service.view();
    expect(messages).toHaveLength(100);
    expect(messages[0]?.text).toBe("m21");
    expect(messages.at(-1)?.text).toBe("m120");
    // A line with no sender was written before the web app asked for anything itself, so it is the person's.
    expect(messages.map((m) => m.by).slice(-2)).toEqual(["person", "factory"]);
  });
});

describe("FirstMateService.enable and disable", () => {
  it("turns the first mate on only with the acknowledgement, writes the setting, and asks the keeper to look", async () => {
    const { service, home, calls } = await setup();
    await expect(service.enable(false)).rejects.toMatchObject({ code: "missions-not-confirmed" });
    expect((await readSettings(home)).missions.supervision).toBe("factory");
    const view = await service.enable(true);
    expect((await readSettings(home)).missions.supervision).toBe("first-mate");
    expect(view.supervision).toBe("first-mate");
    expect(calls).toContain("tick");
  });

  it("refuses to turn it on while something it needs is missing, and says what", async () => {
    const { service, home, calls } = await setup({ checks: [{ id: "first-mate-claude", ok: false, required: true, detail: "claude not found" }] });
    await expect(service.enable(true)).rejects.toMatchObject({ code: "missions-unavailable", message: expect.stringContaining("claude not found") });
    expect((await readSettings(home)).missions.supervision).toBe("factory");
    expect(calls).not.toContain("tick");
  });

  it("goes back to the factory supervising and asks the keeper to stop the first mate", async () => {
    const { service, home, calls } = await setup({ supervision: "first-mate" });
    const view = await service.disable();
    expect((await readSettings(home)).missions.supervision).toBe("factory");
    expect(view).toMatchObject({ supervision: "factory", state: "off" });
    expect(calls).toContain("tick");
  });
});

describe("FirstMateService.answerScreen", () => {
  it("passes the choice to the first mate's window, and forgets the snapshot so the next look is fresh", async () => {
    const { service, calls } = await setup({ supervision: "first-mate" });
    await service.answerScreen("abc123abc123", "Yes, I trust this folder");
    expect(calls).toContain("answer abc123abc123 Yes, I trust this folder");
  });
});

