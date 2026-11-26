import { chmod, mkdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { daemonIsUp, FactoryHome, NoMistakesClient, gateEnv, nmHome, socketPathProblem } from "../src";
import { testPath } from "./fake-firstmate";
import { fakeNoMistakes } from "./fake-nomistakes";
import { readFixture } from "./fixtures";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const RUN = "01M8926RWTKKZYSHX4XNC4BHDD";
const FAILED_RUN = "01M893QBBFSGWP3B8PRVKV0TNZ";

async function setup() {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  const fake = await fakeNoMistakes(home, base);
  const client = new NoMistakesClient({ home, env: { PATH: testPath(fake.bin) } });
  return { base, home, fake, client };
}

describe("environment", () => {
  it("gives no-mistakes its own home inside the factory, with telemetry and update checks off", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const env = gateEnv(home, { PATH: "/usr/bin", KEEP: "1" });
    expect(env).toMatchObject({ NM_HOME: nmHome(home), NO_MISTAKES_TELEMETRY: "off", NO_MISTAKES_NO_UPDATE_CHECK: "1", KEEP: "1" });
    expect(nmHome(home)).toBe(path.join(home.root, ".local", "nm-home"));
  });

  it("warns when the daemon socket path would be too long for macOS", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    expect(socketPathProblem(home)).toBeNull();
    const long = await FactoryHome.init(path.join(base, "a".repeat(100)));
    expect(socketPathProblem(long)).toMatch(/fewer than 103/);
  });
});

describe("NoMistakesClient", () => {
  it("reports the installed version, or null when the tool is missing", async () => {
    const { client, home } = await setup();
    expect(await client.version()).toBe("v1.111.0");
    expect(await new NoMistakesClient({ home, env: { PATH: "/usr/bin:/bin" } }).version()).toBeNull();
  });

  it("reads a run by id and passes the factory's home to the tool", async () => {
    const { client, fake } = await setup();
    await fake.daemonUp();
    await fake.put(`status.${RUN}.toon`, readFixture("nm-axi-status.gate-review.toon"));
    const run = await client.status({ run: RUN });
    expect(run).toMatchObject({ id: RUN, gate: { step: "review" } });
    expect((await fake.calls()).map((c) => c.slice(1).join(" "))).toEqual(["daemon status", `axi status --run ${RUN}`]);
  });

  it("reads the newest run of the branch checked out in a folder", async () => {
    const { client, fake, base } = await setup();
    await fake.daemonUp();
    await mkdir(path.join(base, "wt"), { recursive: true });
    const worktree = await realpath(path.join(base, "wt")); // the tool reports the real path, and tmp is a symlink on macOS
    await fake.put(`status.${RUN}.toon`, readFixture("nm-axi-status.gate-review.toon"));
    await fake.put("cwd.map", `${worktree} ${RUN}\n`);
    expect((await client.status({ cwd: worktree }))?.id).toBe(RUN);
    const call = (await fake.calls()).find((c) => c[1] === "axi");
    expect(call?.slice(1)).toEqual(["axi", "status"]);
    expect(call?.[0]).toBe(worktree); // run inside the checkout, with no --run
  });

  it("asks about a run by id from a neutral folder, never from the folder the server happens to run in", async () => {
    // The tests themselves run inside a git repo, which is where `factory serve` is often started. Asked from there, the tool nests its answer.
    const { client, fake } = await setup();
    await fake.daemonUp();
    await fake.put(`status.${RUN}.toon`, readFixture("nm-axi-status.gate-review.toon"));
    await fake.put(`rounds.${RUN}.review.json`, readFixture("nm-axi-rounds.review.final.json"));
    await fake.put(`logs.${RUN}.review.toon`, readFixture("nm-axi-logs.review.gate.toon"));
    expect((await client.status({ run: RUN }))?.gate?.step).toBe("review");
    await client.rounds(RUN, "review");
    await client.logs(RUN, "review");
    await client.daemonRunning(true);

    const neutral = await realpath(tmpdir());
    const where = (await fake.calls()).map((c) => c[0]);
    expect(where.length).toBeGreaterThanOrEqual(5);
    expect(new Set(where)).toEqual(new Set([neutral]));
    expect(await realpath(process.cwd())).not.toBe(neutral); // so the neutral folder is a choice, not luck
  });

  it("accepts a run nested under another branch when it is the run that was asked for", async () => {
    const { client, fake } = await setup();
    await fake.daemonUp();
    await fake.put(`status.${RUN}.toon`, readFixture("nm-axi-status.gate-review.toon"));
    await fake.put(`status.${RUN}.nested`, "");
    const run = await client.status({ run: RUN });
    expect(run).toMatchObject({ id: RUN, gate: { step: "review" }, outcome: null });
  });

  it("does not take a nested run for the run asked for when the id differs", async () => {
    const { client, fake } = await setup();
    await fake.daemonUp();
    const other = "01M89999999999999999999999";
    await fake.put(`status.${other}.toon`, readFixture("nm-axi-status.gate-review.toon")); // describes RUN, not `other`
    await fake.put(`status.${other}.nested`, "");
    expect(await client.status({ run: other })).toBeNull();
  });

  it("treats another branch's run as no run when asked by checkout, which is how the tool says a branch has none yet", async () => {
    const { client, fake, base } = await setup();
    await fake.daemonUp();
    await mkdir(path.join(base, "wt"), { recursive: true });
    const wt = await realpath(path.join(base, "wt"));
    await fake.put("status.other.toon", readFixture("nm-axi-status.gate-review.toon"));
    expect(await client.status({ cwd: wt })).toBeNull();
  });

  it("returns null for a run that does not exist", async () => {
    const { client, fake } = await setup();
    await fake.daemonUp();
    expect(await client.status({ run: "01M89999999999999999999999" })).toBeNull();
  });

  it("reads a failed run even though the tool exits non-zero for it", async () => {
    const { client, fake } = await setup();
    await fake.daemonUp();
    await fake.put(`status.${FAILED_RUN}.toon`, readFixture("nm-axi-run.error-no-trusted-main.toon"));
    await fake.put(`status.${FAILED_RUN}.exit`, "1");
    expect(await client.status({ run: FAILED_RUN })).toMatchObject({ status: "failed", outcome: "failed", error: expect.stringContaining("trusted default branch") });
  });

  it("never reaches the tool's axi commands while the daemon is down, because they would start one of their own", async () => {
    const { client, fake } = await setup();
    await fake.put(`status.${RUN}.toon`, readFixture("nm-axi-status.gate-review.toon"));
    await expect(client.status({ run: RUN })).rejects.toMatchObject({ code: "gate-unavailable", message: expect.stringContaining("daemon is not running") });
    await expect(client.rounds(RUN, "review")).rejects.toMatchObject({ code: "gate-unavailable" });
    await expect(client.logs(RUN, "review")).rejects.toMatchObject({ code: "gate-unavailable" });
    expect((await fake.calls()).every((c) => c[1] === "daemon")).toBe(true);
  });

  it("says the tool is missing when it is not installed", async () => {
    const { home } = await setup();
    const bare = new NoMistakesClient({ home, env: { PATH: "/usr/bin:/bin" } });
    await expect(bare.status({ run: RUN })).rejects.toMatchObject({ code: "gate-unavailable", message: expect.stringContaining("not installed") });
  });

  it("refuses ids and step names that are not what the tool uses, before running anything", async () => {
    const { client, fake } = await setup();
    await fake.daemonUp();
    await expect(client.status({ run: "../etc/passwd" })).rejects.toMatchObject({ code: "gate-failed" });
    await expect(client.rounds("not-a-run", "review")).rejects.toMatchObject({ code: "gate-failed" });
    await expect(client.rounds(RUN, "review; rm -rf /")).rejects.toMatchObject({ code: "gate-failed" });
    await expect(client.logs(RUN, "--full")).rejects.toMatchObject({ code: "gate-failed" });
    expect((await fake.calls()).filter((c) => c[1] === "axi")).toEqual([]);
  });

  it("reads the rounds and the log of a step", async () => {
    const { client, fake } = await setup();
    await fake.daemonUp();
    await fake.put(`rounds.${RUN}.review.json`, readFixture("nm-axi-rounds.review.final.json"));
    await fake.put(`logs.${RUN}.review.toon`, readFixture("nm-axi-logs.review.gate.toon"));
    expect((await client.rounds(RUN, "review")).map((r) => r.trigger)).toEqual(["initial", "auto_fix"]);
    expect((await client.logs(RUN, "review")).lines).toContain("claude started pid=18518");
    const axi = (await fake.calls()).filter((c) => c[1] === "axi").map((c) => c.slice(1).join(" "));
    expect(axi).toEqual([`axi rounds --step review --run ${RUN} --json`, `axi logs --step review --run ${RUN}`]);
  });

  it("reports the tool's own error for rounds, and an empty answer as a failure", async () => {
    const { client, fake } = await setup();
    await fake.daemonUp();
    await expect(client.rounds(RUN, "review")).rejects.toMatchObject({ code: "gate-failed", message: "no rounds recorded" });
    await expect(client.logs(RUN, "review")).rejects.toMatchObject({ code: "gate-failed", message: "no log for that step" });
  });

  it("fails clearly when the tool prints nothing for a status", async () => {
    const { home, fake } = await setup();
    await fake.daemonUp();
    // A tool that exits 3 and prints nothing.
    const silent = path.join(fake.bin, "..", "silent");
    await mkdir(silent, { recursive: true });
    await writeFile(path.join(silent, "no-mistakes"), '#!/bin/bash\nif [ "$1" = daemon ]; then echo "daemon running"; exit 0; fi\nexit 3\n');
    await chmod(path.join(silent, "no-mistakes"), 0o755);
    const client = new NoMistakesClient({ home, env: { PATH: testPath(silent) } });
    await expect(client.status({ run: RUN })).rejects.toMatchObject({ code: "gate-failed", message: expect.stringContaining("printed nothing") });
  });

  it("remembers whether the daemon is up for a few seconds, so a busy page does not spawn a process per request", async () => {
    const { client, fake } = await setup();
    await fake.daemonUp();
    await client.daemonRunning();
    await client.daemonRunning();
    await client.daemonRunning();
    expect((await fake.calls()).filter((c) => c[1] === "daemon")).toHaveLength(1);
    await client.daemonRunning(true);
    expect((await fake.calls()).filter((c) => c[1] === "daemon")).toHaveLength(2);
  });
});

describe("daemonIsUp", () => {
  it("reads the words the real tool prints, because it exits 0 whether the daemon is up or not", () => {
    expect(daemonIsUp(0, "  \u25cf daemon running (pid 18233)\n")).toBe(true);
    expect(daemonIsUp(0, "  \u25cb daemon not running\n")).toBe(false);
    expect(daemonIsUp(0, "  \u25cb daemon not running")).toBe(false);
    // A capital letter at the start of the sentence is the same words.
    expect(daemonIsUp(0, "  \u25cf Daemon running (pid 18233)")).toBe(true);
    expect(daemonIsUp(0, "  \u25cb Daemon not running")).toBe(false);
  });

  it("says no for a failed command, whatever it printed, and for nothing printed", () => {
    expect(daemonIsUp(1, "  \u25cf daemon running (pid 18233)")).toBe(false);
    expect(daemonIsUp(1, "  \u25cb daemon not running")).toBe(false);
    expect(daemonIsUp(0, "")).toBe(false);
    expect(daemonIsUp(0, "daemon socket path /x is 117 bytes, over the 103-byte limit for Unix sockets on this platform")).toBe(false);
  });

  it("does not mistake a sentence that only mentions the word running for a daemon that is up", () => {
    expect(daemonIsUp(0, "runs are running, the daemon is not")).toBe(false);
    expect(daemonIsUp(0, "3 runs running")).toBe(false);
  });
});
