import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { type Project, checkGateReadiness } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const sh = promisify(execFile);
const project: Project = { name: "acme-web", remote: "x", default_branch: "main", delivery_mode: "no-mistakes", skills: [] };

async function checkout(base: string, origin: string) {
  const dir = path.join(base, "checkout");
  await mkdir(dir);
  await sh("git", ["-C", dir, "init", "-q", "-b", "main"]);
  await sh("git", ["-C", dir, "remote", "add", "origin", origin]);
  return dir;
}

describe("the readiness checks and a remote that wants a sign-in", () => {
  it("tell git never to stop and ask, whatever the environment said", async () => {
    const base = await tempDir();
    const real = (await sh("sh", ["-c", "command -v git"])).stdout.trim();
    const bin = path.join(base, "bin");
    await mkdir(bin);
    const log = path.join(base, "seen.log");
    await writeFile(path.join(bin, "git"), `#!/bin/sh\necho "$GIT_TERMINAL_PROMPT" >> "${log}"\nexec "${real}" "$@"\n`);
    await chmod(path.join(bin, "git"), 0o755);
    const dir = await checkout(base, "/nowhere/origin.git");
    await checkGateReadiness(project, dir, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_TERMINAL_PROMPT: "1" } });
    const seen = (await readFile(log, "utf8")).split("\n").filter((l) => l !== "");
    expect(seen.length).toBeGreaterThan(3);
    expect(new Set(seen)).toEqual(new Set(["0"]));
  });

  it("finish at once for a remote that answers 401, instead of waiting for a name and password", async () => {
    const base = await tempDir();
    const server = createServer((_req, res) => {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="x"' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const dir = await checkout(base, `http://127.0.0.1:${port}/acme/web.git`);
      const started = Date.now();
      const res = await checkGateReadiness(project, dir, { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(res.checks.find((c) => c.id === "default-branch-on-origin")).toMatchObject({ status: "fail", detail: expect.stringContaining("Could not reach origin") });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
