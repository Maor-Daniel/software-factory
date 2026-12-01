import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { spawnStreaming } from "../src";

const sh = (script: string) => ["-c", script];
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("spawnStreaming", () => {
  it("ends when aborted on its first line, however the process group dies", async () => {
    // A child forked at the wrong moment can escape the group kill and hold the pipes open: the turn must still end promptly.
    for (let i = 0; i < 40; i++) {
      const c = new AbortController();
      const r = await spawnStreaming("sh", sh("echo a; echo b; sleep 30"), { signal: c.signal, onLine: () => c.abort() });
      expect(r.ended).toBe("aborted");
    }
  }, 20_000);

  it("hands over lines as they arrive, not at the end", async () => {
    const seen: number[] = [];
    const t0 = Date.now();
    const res = await spawnStreaming("bash", sh("echo one; sleep 0.4; echo two"), { onLine: () => seen.push(Date.now() - t0) });
    expect(res).toMatchObject({ code: 0, ended: null });
    expect(seen).toHaveLength(2);
    expect(seen[1]! - seen[0]!).toBeGreaterThan(250);
  });

  it("joins a line split across chunks and keeps the last line without a newline", async () => {
    const lines: string[] = [];
    await spawnStreaming("bash", sh("printf 'ab'; sleep 0.1; printf 'cd\\nlast'"), { onLine: (l) => lines.push(l) });
    expect(lines).toEqual(["abcd", "last"]);
  });

  it("reports the exit code and what went to stderr", async () => {
    const res = await spawnStreaming("bash", sh("echo oops >&2; exit 3"), { onLine: () => {} });
    expect(res).toMatchObject({ code: 3, stderr: "oops", ended: null });
  });

  it("says a missing program is missing", async () => {
    const res = await spawnStreaming("definitely-not-a-program-xyz", [], { onLine: () => {} });
    expect(res.code).toBe(127);
  });

  it("gives the process no stdin", async () => {
    const lines: string[] = [];
    const res = await spawnStreaming("bash", sh("if read -t 2 x; then echo got; else echo none; fi"), { onLine: (l) => lines.push(l) });
    expect(res.code).toBe(0);
    expect(lines).toEqual(["none"]);
  });

  it("ends the whole group on abort, including a grandchild", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "sf-spawn-"));
    try {
      const pidFile = path.join(dir, "pid");
      const controller = new AbortController();
      const run = spawnStreaming("bash", sh(`sleep 30 & echo $! > ${pidFile}; echo started; wait`), {
        signal: controller.signal,
        onLine: () => controller.abort(),
      });
      const res = await run;
      expect(res.ended).toBe("aborted");
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      await new Promise((r) => setTimeout(r, 200));
      expect(alive(pid)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not start when already aborted", async () => {
    const lines: string[] = [];
    const res = await spawnStreaming("bash", sh("sleep 5; echo late"), { signal: AbortSignal.abort(), onLine: (l) => lines.push(l) });
    expect(res.ended).toBe("aborted");
    expect(lines).toEqual([]);
  });

  it("ends a process that runs too long", async () => {
    const res = await spawnStreaming("bash", sh("sleep 30"), { timeoutMs: 200, onLine: () => {} });
    expect(res.ended).toBe("timeout");
  });

  it("ends a process that prints too much", async () => {
    const res = await spawnStreaming("bash", sh("yes aaaaaaaaaa"), { maxBytes: 5000, onLine: () => {} });
    expect(res.ended).toBe("overflow");
  });

  it("runs in the folder it is given and with the environment it is given", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "sf-spawn-"));
    try {
      await writeFile(path.join(dir, "marker"), "x");
      const lines: string[] = [];
      await spawnStreaming("bash", sh("ls; echo $ONLY_HERE"), { cwd: dir, env: { PATH: process.env.PATH, ONLY_HERE: "yes" }, onLine: (l) => lines.push(l) });
      expect(lines).toEqual(["marker", "yes"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
