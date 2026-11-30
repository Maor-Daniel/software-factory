import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import path from "node:path";
import type { RelaunchSpec } from "./redeploy";

/**
 * What the helper does, as a program of its own so it outlives the server that started it: wait for that server to be gone (which also frees
 * its port), start the same command with its output in the log file, then watch that the new server answers, and write what it saw in the log.
 * It is plain JavaScript run by `node -e`, with the spec as its one argument.
 */
export const RELAUNCH_SCRIPT = String.raw`
const { spawn } = require("node:child_process");
const { appendFileSync, openSync } = require("node:fs");
const spec = JSON.parse(process.argv[1]);
const log = (m) => { try { appendFileSync(spec.logFile, "[relaunch " + new Date().toISOString() + "] " + m + "\n"); } catch {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
(async () => {
  for (let i = 0; i < 150 && alive(spec.pid); i++) await sleep(200);
  if (alive(spec.pid)) { log("the old server (pid " + spec.pid + ") did not end within 30 seconds, so nothing was started"); return; }
  const out = openSync(spec.logFile, "a");
  const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["ignore", out, out] });
  let failed = false;
  child.on("error", (e) => { failed = true; log("could not start: " + e.message); });
  child.unref();
  log("started pid " + child.pid + ": " + [spec.command, ...spec.args].join(" "));
  for (let i = 0; i < 60 && !failed; i++) {
    await sleep(500);
    try {
      const res = await fetch("http://127.0.0.1:" + spec.port + "/api/health", { signal: AbortSignal.timeout(1000) });
      log("the new server answers on port " + spec.port + " (HTTP " + res.status + ")");
      return;
    } catch {}
  }
  if (failed) return;
  log("the new server did not answer on port " + spec.port + " within 30 seconds. Read the lines above for why, or start it by hand: " + [spec.command, ...spec.args].join(" "));
})();
`;

/** Starts the helper, detached from this process and from its terminal, so it survives this server ending. */
export function spawnRelauncher(spec: RelaunchSpec): void {
  mkdirSync(path.dirname(spec.logFile), { recursive: true });
  const out = openSync(spec.logFile, "a");
  const child = spawn(process.execPath, ["-e", RELAUNCH_SCRIPT, JSON.stringify(spec)], { detached: true, stdio: ["ignore", out, out], windowsHide: true });
  child.unref();
}
