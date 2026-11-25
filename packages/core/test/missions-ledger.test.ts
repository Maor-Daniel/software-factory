import { appendFile, copyFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FleetLedgerTail, parseSnapshot, recordsFromSnapshotRow } from "../src";
import { fixturePath, readFixture } from "./fixtures";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const line = (o: object) => `${JSON.stringify(o)}\n`;
const status = (task: string, state: string) => ({ v: 1, ts: 1, event: "task.status", task, state, key: null, text: " x" });

async function setup() {
  const dir = await tempDir();
  const file = path.join(dir, "fleet-ledger.jsonl");
  const tail = new FleetLedgerTail(file, path.join(dir, "offset.json"));
  return { dir, file, tail };
}

describe("FleetLedgerTail", () => {
  it("returns nothing while the ledger does not exist yet", async () => {
    const { tail } = await setup();
    expect(await tail.poll()).toMatchObject({ records: [], skipped: 0 });
  });

  it("reads new records once, resuming by byte offset after commit", async () => {
    const { file, tail } = await setup();
    await writeFile(file, line(status("a", "working")) + line(status("a", "done")));

    const first = await tail.poll();
    expect(first.records.map((r) => r.event === "task.status" && r.state)).toEqual(["working", "done"]);
    await first.commit();

    expect((await tail.poll()).records).toEqual([]);

    await appendFile(file, line(status("b", "working")));
    const second = await tail.poll();
    expect(second.records.map((r) => r.task)).toEqual(["b"]);
  });

  it("replays records that were not committed, so a crash cannot lose them", async () => {
    const { file, tail } = await setup();
    await writeFile(file, line(status("a", "working")));
    expect((await tail.poll()).records).toHaveLength(1); // read but never committed
    expect((await tail.poll()).records).toHaveLength(1);
  });

  it("waits for a record that is only half written", async () => {
    const { file, tail } = await setup();
    const whole = line(status("a", "working"));
    await writeFile(file, whole + whole.slice(0, 20));
    const first = await tail.poll();
    expect(first.records).toHaveLength(1);
    await first.commit();

    await appendFile(file, whole.slice(20));
    const second = await tail.poll();
    expect(second.records).toHaveLength(1);
    expect(second.skipped).toBe(0);
  });

  it("skips and counts lines it cannot use, including events it does not know", async () => {
    const { file, tail } = await setup();
    await writeFile(
      file,
      "not json\n" + line({ v: 1, ts: 1, event: "task.from_the_future", task: "a" }) + "\n" + line(status("a", "working")),
    );
    const batch = await tail.poll();
    expect(batch.records).toHaveLength(1);
    expect(batch.skipped).toBe(2);
  });

  it("starts over when the file shrinks or is replaced", async () => {
    const { dir, file, tail } = await setup();
    await writeFile(file, line(status("a", "working")) + line(status("a", "done")) + line(status("a", "working")));
    await (await tail.poll()).commit();

    await writeFile(file, line(status("b", "working"))); // shorter than the saved offset
    const truncated = await tail.poll();
    expect(truncated.records.map((r) => r.task)).toEqual(["b"]);
    await truncated.commit();

    // Replaced by a file of the same or larger size: only the inode tells.
    const replacement = path.join(dir, "new.jsonl");
    await writeFile(replacement, line(status("c", "working")));
    await rm(file);
    await rename(replacement, file);
    expect((await tail.poll()).records.map((r) => r.task)).toEqual(["c"]);
  });

  it("reads the real stand-in ledger captured in the spike", async () => {
    const { file, tail } = await setup();
    await copyFile(fixturePath("fm-fleet-ledger.live-stub.jsonl"), file);
    const batch = await tail.poll();
    expect(batch.records).toHaveLength(12);
    expect(batch.skipped).toBe(0);
    expect(new Set(batch.records.map((r) => r.task))).toEqual(new Set(["e3-stub", "e6-a", "e6-b"]));
  });
});

describe("fleet snapshot", () => {
  it("parses the real snapshots from the spike", () => {
    const empty = parseSnapshot(readFixture("fm-fleet-snapshot.empty.json"));
    expect(empty.tasks).toEqual([]);

    const one = parseSnapshot(readFixture("fm-fleet-snapshot.one-task.json"));
    expect(one.tasks).toHaveLength(1);
    expect(one.tasks[0]).toMatchObject({ id: "e3-stub", kind: "ship", paths: { status_log: { last_event: { state: "working" } } } });

    const three = parseSnapshot(readFixture("fm-fleet-snapshot.three-tasks.json"));
    expect(three.tasks.map((t) => t.id).sort()).toEqual(["e3-stub", "e6-a", "e6-b"]);
  });

  it("keeps fields it does not know about", () => {
    const text = JSON.stringify({ schema: "fm-fleet-snapshot.v1", generated: "t", tasks: [{ id: "x", kind: "ship", future: { a: 1 } }], brand_new: true });
    const snap = parseSnapshot(text) as unknown as { brand_new: boolean; tasks: { future: unknown }[] };
    expect(snap.brand_new).toBe(true);
    expect(snap.tasks[0]?.future).toEqual({ a: 1 });
  });

  it("refuses a snapshot it does not understand, saying why", () => {
    expect(() => parseSnapshot("{nope")).toThrow(/not valid JSON/);
    expect(() => parseSnapshot(JSON.stringify({ schema: "fm-fleet-snapshot.v2", tasks: [] }))).toThrow(/unsupported schema: fm-fleet-snapshot.v2/);
    expect(() => parseSnapshot(JSON.stringify({ schema: "fm-fleet-snapshot.v1", generated: "t" }))).toThrow(/unexpected shape/);
  });

  it("turns a snapshot row into the records the ledger would have delivered", () => {
    const one = parseSnapshot(readFixture("fm-fleet-snapshot.one-task.json"));
    const records = recordsFromSnapshotRow(one.tasks[0] as NonNullable<(typeof one.tasks)[0]>, 100);
    expect(records.map((r) => r.event)).toEqual(["task.dispatched", "task.status"]);
    expect(records[1]).toMatchObject({ event: "task.status", state: "working", text: "stub: setup complete" });

    const withPr = recordsFromSnapshotRow({ id: "t", kind: "ship", pr: { url: "https://github.com/a/b/pull/1" } }, 100);
    expect(withPr.map((r) => r.event)).toEqual(["task.dispatched", "task.pr_ready"]);
  });
});
