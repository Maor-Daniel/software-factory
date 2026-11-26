import path from "node:path";
import { describe, expect, it } from "vitest";
import { type ExecFn, FirstmateScripts, REQUEST_ID, parseNote, parseReady, parseReceipts } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

// The shapes a real first mate printed in the spike (docs/adapter-contracts.md section 9). The paths and names are made up.
const READY = '{"schema":"fm-primary-ready.v1","home":"x/home","observed_at":"2026-11-26T19:29:25Z","lock":{"state":"held","pid":38716,"live_harness":true},"wake_consumer":{"state":"healthy","reason":"supervised","beacon_age_seconds":27},"posture":{"state":"present"},"can_receive":true}';
const READY_STALE = '{"schema":"fm-primary-ready.v1","lock":{"state":"stale"},"wake_consumer":{"state":"unknown"},"can_receive":false}';
const NOTE = '{"schema":"fm-inbox-note.v1","outcome":"created","id":"1795721524-V8FGUS","request_id":"spike-teardown-001","saved":true,"announced":true,"acknowledged":false,"path":"/tmp/x/state/inbox/1795721524-V8FGUS.note"}';
const RECEIPTS = '{"schema":"fm-inbox-receipts.v1","pending":[],"handled":[{"id":"1795721524-V8FGUS"}],"replies":[{"id":"1795721524-V8FGUS","at":"2026-11-26T19:33:00Z","body":"Done: the scout is torn down.","cursor":"000000000001"}],"reply_cursor":"000000000001","omitted":[]}';

describe("parseReady", () => {
  it("reads a live first mate and a stale one", () => {
    expect(parseReady(READY)).toMatchObject({ lock: { state: "held", pid: 38716, live_harness: true }, wake_consumer: { state: "healthy", beacon_age_seconds: 27 }, can_receive: true });
    expect(parseReady(READY_STALE)).toMatchObject({ lock: { state: "stale" }, can_receive: false });
    expect(parseReady(READY.replace('"can_receive":true', '"can_receive":"unknown"'))?.can_receive).toBe("unknown");
  });

  it("finds the JSON among banner lines, and gives nothing for anything else", () => {
    expect(parseReady(`WATCHER DOWN - SUPERVISION IS OFF\n${READY}\ntrailing`)).not.toBeNull();
    for (const bad of ["", "fm-inbox: usage: fm-inbox.sh ready", "{not json}", '{"schema":"other"}', '{"schema":"fm-primary-ready.v1"}', "null"]) {
      expect(parseReady(bad), bad).toBeNull();
    }
  });
});

describe("parseNote and parseReceipts", () => {
  it("reads what a saved note and the replies look like", () => {
    expect(parseNote(NOTE)).toMatchObject({ outcome: "created", id: "1795721524-V8FGUS", saved: true });
    expect(parseNote(NOTE.replace('"created"', '"replay"'))?.outcome).toBe("replay");
    expect(parseReceipts(RECEIPTS)).toMatchObject({ pending: [], replies: [{ id: "1795721524-V8FGUS", body: "Done: the scout is torn down.", cursor: "000000000001" }], reply_cursor: "000000000001" });
  });

  it("rejects a reply of another version, and a note that does not say it was saved", () => {
    expect(parseReady(READY.replace("fm-primary-ready.v1", "fm-primary-ready.v2"))).toBeNull();
    expect(parseNote(NOTE.replace("fm-inbox-note.v1", "fm-inbox-note.v2"))).toBeNull();
    expect(parseReceipts(RECEIPTS.replace("fm-inbox-receipts.v1", "fm-inbox-receipts.v2"))).toBeNull();
    expect(parseNote(NOTE.replace('"saved":true,', ""))).toBeNull();
  });

  it("treats missing lists as empty, and rejects what is not a note or receipts", () => {
    expect(parseReceipts('{"schema":"fm-inbox-receipts.v1"}')).toMatchObject({ pending: [], handled: [], replies: [] });
    for (const bad of ["", "error: unknown option", '{"schema":"fm-inbox-note.v1","outcome":"created","id":"","saved":true}']) expect(parseNote(bad), bad).toBeNull();
    expect(parseReceipts(NOTE)).toBeNull();
    expect(parseReceipts('{"schema":"fm-inbox-receipts.v1","replies":[{"body":"x"}]}')).toBeNull();
  });
});

describe("REQUEST_ID", () => {
  it("accepts what firstmate accepts and nothing that could be read as an option or a path", () => {
    for (const ok of ["a", "fa-1795721524-abc", "A.b_c:d-e", "x".repeat(128)]) expect(REQUEST_ID.test(ok), ok).toBe(true);
    for (const bad of ["", "x".repeat(129), "has space", "a/b", "a;b", "-n", "a\nb", "é"]) expect(REQUEST_ID.test(bad), bad).toBe(false);
  });
});

describe("the inbox scripts", () => {
  /** Scripts that run a recording ExecFn, so what is called and with what is visible. */
  function scripts(reply: (args: string[]) => { code?: number; stdout?: string }) {
    const calls: string[][] = [];
    const exec: ExecFn = async (file, args) => {
      calls.push([path.basename(file), ...args]);
      const r = reply(args);
      return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: "" };
    };
    return { calls, scripts: new FirstmateScripts("/fm", {}, exec) };
  }

  it("asks whether a first mate is live with no flag, and gives null when nothing readable came back", async () => {
    const live = scripts(() => ({ stdout: READY }));
    expect((await live.scripts.ready())?.can_receive).toBe(true);
    expect(live.calls).toEqual([["fm-inbox.sh", "ready"]]);
    const none = scripts(() => ({ code: 1, stdout: "fm-inbox: usage" }));
    expect(await none.scripts.ready()).toBeNull();
  });

  it("leaves a note with a request id and the text after --, so a note that starts with a dash is not an option", async () => {
    const s = scripts(() => ({ stdout: NOTE }));
    const note = await s.scripts.inboxNote("fa-1", "  -n tear it down\r\n");
    expect(note.id).toBe("1795721524-V8FGUS");
    expect(s.calls).toEqual([["fm-inbox.sh", "note", "--request-id", "fa-1", "--json", "--", "-n tear it down"]]);
  });

  it("accepts a note that was saved but not announced (exit 3), and fails for one that was not saved", async () => {
    const unannounced = scripts(() => ({ code: 3, stdout: NOTE.replace('"announced":true', '"announced":false') }));
    expect((await unannounced.scripts.inboxNote("fa-2", "hello")).announced).toBe(false);
    const broken = scripts(() => ({ code: 1, stdout: "" }));
    await expect(broken.scripts.inboxNote("fa-3", "hello")).rejects.toMatchObject({ code: "mission-failed" });
    const notSaved = scripts(() => ({ stdout: NOTE.replace('"saved":true', '"saved":false') }));
    await expect(notSaved.scripts.inboxNote("fa-4", "hello")).rejects.toMatchObject({ code: "mission-failed" });
  });

  it("refuses a bad request id or an empty note before anything runs, and cuts a very long note", async () => {
    const s = scripts(() => ({ stdout: NOTE }));
    await expect(s.scripts.inboxNote("has space", "x")).rejects.toMatchObject({ code: "mission-failed" });
    await expect(s.scripts.inboxNote("fa-5", "  \n ")).rejects.toMatchObject({ code: "mission-failed" });
    expect(s.calls).toEqual([]);
    await s.scripts.inboxNote("fa-6", "y".repeat(9000));
    expect(s.calls[0]?.at(-1)?.length).toBe(4000);
  });

  it("reads receipts, after a cursor when given one, and fails when they cannot be read", async () => {
    const s = scripts(() => ({ stdout: RECEIPTS }));
    expect((await s.scripts.inboxReceipts()).replies).toHaveLength(1);
    await s.scripts.inboxReceipts("000000000001");
    expect(s.calls).toEqual([["fm-inbox.sh", "receipts"], ["fm-inbox.sh", "receipts", "--after", "000000000001"]]);
    const bad = scripts(() => ({ code: 2, stdout: "fm-inbox: unknown option" }));
    await expect(bad.scripts.inboxReceipts()).rejects.toMatchObject({ code: "mission-failed" });
  });
});
