import { execFile } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { FactoryHome } from "./home";

const execFileP = promisify(execFile);

export type CheckStatus = "pass" | "warn" | "fail";

export interface CheckResult {
  id: string;
  status: CheckStatus;
  detail: string;
}

/** Locate an executable on PATH without spawning anything. */
export async function findOnPath(bin: string, pathEnv: string = process.env.PATH ?? ""): Promise<string | null> {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir === "") continue;
    const full = path.join(dir, bin);
    try {
      await access(full, constants.X_OK);
      if ((await stat(full)).isFile()) return full;
    } catch {
      // not here
    }
  }
  return null;
}

async function run(bin: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout } = await execFileP(bin, args, { timeout: 10_000, windowsHide: true });
    return { ok: true, out: stdout.trim() };
  } catch {
    return { ok: false, out: "" };
  }
}

/** Environment checks for a (new) machine. Never reads, prints or stores credentials. */
export async function runDoctor(home?: FactoryHome): Promise<CheckResult[]> {
  const results: CheckResult[] = [];

  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  results.push({
    id: "node",
    status: nodeOk ? "pass" : "fail",
    detail: nodeOk ? `Node ${process.versions.node}` : `Node ${process.versions.node}; need >= 22.13 for node:sqlite`,
  });

  const git = await findOnPath("git");
  results.push(
    git
      ? { id: "git", status: "pass", detail: (await run("git", ["--version"])).out || "git found" }
      : { id: "git", status: "fail", detail: "git not found on PATH" },
  );

  const gh = await findOnPath("gh");
  if (!gh) {
    results.push({ id: "gh", status: "warn", detail: "gh not found, and GitHub activity needs it" });
  } else {
    results.push({ id: "gh", status: "pass", detail: (await run("gh", ["--version"])).out.split("\n")[0] ?? "gh found" });
    // Exit code only: the output of `gh auth status` names the account and is deliberately discarded.
    const auth = await run("gh", ["auth", "status"]);
    results.push({
      id: "gh-auth",
      status: auth.ok ? "pass" : "warn",
      detail: auth.ok ? "gh is authenticated" : "gh is not authenticated (run `gh auth login`)",
    });
  }

  for (const [id, bin, needed] of [
    ["no-mistakes", "no-mistakes", "review and test gate"],
    ["agent-claude", "claude", "running missions with Claude Code"],
  ] as const) {
    const found = await findOnPath(bin);
    results.push({
      id,
      status: found ? "pass" : "warn",
      detail: found ? `${bin} found` : `${bin} not found, and it is needed for ${needed}`,
    });
  }

  // Loaded here, because the browser lookup itself uses findOnPath from this file.
  const { findChrome } = await import("./references/thumbnail");
  const chrome = await findChrome(process.env);
  results.push({
    id: "chrome",
    status: chrome ? "pass" : "warn",
    detail: chrome ? `${path.basename(chrome)} found, for reference screenshots` : "No Chrome, Chromium or Edge found, so a reference cannot get a screenshot of its page. Install one, set FACTORY_CHROME, or upload a screenshot instead",
  });

  if (home) {
    let hasFirstmate = false;
    try {
      await stat(home.resolve(".tools", "firstmate", "AGENTS.md"));
      hasFirstmate = true;
    } catch {
      // not cloned yet
    }
    results.push({
      id: "firstmate",
      status: hasFirstmate ? "pass" : "warn",
      detail: hasFirstmate ? "firstmate clone present" : "firstmate not cloned into .tools/ yet",
    });

    // Loaded here for the same reason as the browser lookup: tools.ts uses findOnPath from this file.
    const { describeDrift, toolReport } = await import("./tools");
    results.push({ id: "pinned-tools", ...describeDrift(await toolReport(home)) });
  }
  return results;
}
