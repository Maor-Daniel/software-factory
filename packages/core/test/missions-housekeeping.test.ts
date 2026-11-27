import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FactoryHome, FirstMateLog, Housekeeper, type InboxNote, REQUEST_ID, tidyNote, tidyRequestId } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const PLAN = "w-0a1b2c3d-plan";
const BUILD = "w-0a1b2c3d-build";

async function setup(opts: { enabled?: boolean } = {}) {
  const home = await FactoryHome.init(path.join(await tempDir(), "home"));
  const calls: string[] = [];
  const state = { enabled: opts.enabled ?? true, replay: false, fail: false, seq: 0 };
  const housekeeper = new Housekeeper({
    home,
    scripts: {
      inboxNote: async (requestId: string, text: string): Promise<InboxNote> => {
        calls.push(`note ${requestId} ${text}`);
        if (state.fail) throw new Error("fm-inbox.sh failed");
        return { schema: "fm-inbox-note.v1", outcome: state.replay ? "replay" : "created", id: `note-${++state.seq}`, saved: true };
      },
    },
    keeper: { wake: async () => void calls.push("wake") },
    enabled: async () => state.enabled,
    now: () => new Date("2026-11-27T10:00:00.000Z"),
  });
  return { home, calls, state, housekeeper, log: new FirstMateLog(home) };
}

describe("the note that asks for a finished worker to be torn down", () => {
  it("names the task and what is asked, for each reason, and says nothing that could be taken for an answer to a worker", () => {
    expect(tidyNote(PLAN, "plan-saved")).toBe(`Scout ${PLAN} has finished and the web app has saved its plan. Attest its decision inventory as empty and tear it down.`);
    expect(tidyNote(BUILD, "merged")).toBe(`The pull request of ${BUILD} is merged. Tear down the finished worker ${BUILD}.`);
  });

  it("has a request id firstmate accepts, that differs by task and by reason and is the same each time", () => {
    const ids = [tidyRequestId(PLAN, "plan-saved"), tidyRequestId(BUILD, "merged"), tidyRequestId(BUILD, "plan-saved")];
    expect(ids).toEqual([`hk-plan-saved-${PLAN}`, `hk-merged-${BUILD}`, `hk-plan-saved-${BUILD}`]);
    for (const id of ids) expect(REQUEST_ID.test(id), id).toBe(true);
    expect(tidyRequestId(PLAN, "plan-saved")).toBe(ids[0]);
  });
});

describe("Housekeeper.tidy", () => {
  it("leaves the first mate the note, keeps it in the log as the web app's own, and asks for the first mate to be up to read it", async () => {
    const { housekeeper, calls, log } = await setup();
    expect(await housekeeper.tidy(PLAN, "plan-saved")).toBe("asked");
    expect(calls).toEqual([`note hk-plan-saved-${PLAN} ${tidyNote(PLAN, "plan-saved")}`, "wake"]);
    expect(await log.read()).toEqual([{ id: "note-1", at: "2026-11-27T10:00:00.000Z", text: tidyNote(PLAN, "plan-saved"), by: "factory" }]);
  });

  it("does nothing, and reads nothing from firstmate, while the factory supervises, and asks again as soon as a first mate does", async () => {
    const { housekeeper, calls, state, log } = await setup({ enabled: false });
    expect(await housekeeper.tidy(PLAN, "plan-saved")).toBe("off");
    expect(calls).toEqual([]);
    expect(await log.read()).toEqual([]);
    state.enabled = true;
    expect(await housekeeper.tidy(PLAN, "plan-saved")).toBe("asked");
  });

  it("asks for a task once in a run, so a look at the fleet every few seconds does not run a script each time", async () => {
    const { housekeeper, calls } = await setup();
    await housekeeper.tidy(PLAN, "plan-saved");
    calls.length = 0;
    expect(await housekeeper.tidy(PLAN, "plan-saved")).toBe("already");
    expect(calls).toEqual([]);
    expect(await housekeeper.tidy(BUILD, "merged")).toBe("asked");
  });

  it("does not log or wake for a note firstmate says it already has, as after the server was restarted", async () => {
    const { housekeeper, calls, state, log } = await setup();
    state.replay = true;
    expect(await housekeeper.tidy(PLAN, "plan-saved")).toBe("already");
    expect(calls).toEqual([`note hk-plan-saved-${PLAN} ${tidyNote(PLAN, "plan-saved")}`]);
    expect(await log.read()).toEqual([]);
    calls.length = 0;
    expect(await housekeeper.tidy(PLAN, "plan-saved")).toBe("already");
    expect(calls, "remembered for the rest of the run").toEqual([]);
  });

  it("throws when the note could not be left, logs nothing, and tries again next time", async () => {
    const { housekeeper, state, log, calls } = await setup();
    state.fail = true;
    await expect(housekeeper.tidy(PLAN, "plan-saved")).rejects.toThrow("fm-inbox.sh failed");
    expect(await log.read()).toEqual([]);
    expect(calls).not.toContain("wake");
    state.fail = false;
    expect(await housekeeper.tidy(PLAN, "plan-saved")).toBe("asked");
  });
});

describe("FirstMateLog", () => {
  const file = (home: FactoryHome) => home.resolve(".local", "first-mate", "messages.jsonl");

  it("reads nothing from a log that is not there", async () => {
    const { log } = await setup();
    expect(await log.read()).toEqual([]);
  });

  it("writes one line per note and reads them back in order", async () => {
    const { log, home } = await setup();
    await log.append({ id: "a", at: "t1", text: "first", by: "person" });
    await log.append({ id: "b", at: "t2", text: "second", by: "factory" });
    expect((await readFile(file(home), "utf8")).split("\n").filter(Boolean)).toHaveLength(2);
    expect((await log.read()).map((n) => [n.id, n.by])).toEqual([["a", "person"], ["b", "factory"]]);
  });

  it("takes a line with no sender as the person's, and skips lines that are not notes", async () => {
    const { log, home } = await setup();
    await mkdir(path.dirname(file(home)), { recursive: true });
    await appendFile(file(home), `${JSON.stringify({ id: "old", at: "t", text: "from before" })}\n`);
    await appendFile(file(home), "not json\n");
    await appendFile(file(home), `${JSON.stringify({ id: 7, at: "t", text: "no" })}\n`);
    await appendFile(file(home), `${JSON.stringify({ id: "odd", at: "t", text: "x", by: "somebody" })}\n`);
    await appendFile(file(home), `${JSON.stringify({ id: "new", at: "t", text: "from the web app", by: "factory" })}\n`);
    expect((await log.read()).map((n) => [n.id, n.by])).toEqual([["old", "person"], ["odd", "person"], ["new", "factory"]]);
  });

  it("keeps the latest hundred", async () => {
    const { log, home } = await setup();
    await mkdir(path.dirname(file(home)), { recursive: true });
    for (let i = 1; i <= 130; i++) await appendFile(file(home), `${JSON.stringify({ id: `n${i}`, at: "t", text: `m${i}` })}\n`);
    const notes = await log.read();
    expect(notes).toHaveLength(100);
    expect(notes[0]?.id).toBe("n31");
    expect(notes.at(-1)?.id).toBe("n130");
  });
});
