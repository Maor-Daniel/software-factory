import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Project } from "./schemas";

const execFileP = promisify(execFile);

export interface GateCheck {
  id: "origin-absolute" | "default-branch-on-origin" | "trusted-config" | "gate-installed";
  status: "pass" | "warn" | "fail";
  detail: string;
}

export interface GateReadiness {
  /** The repo can be gated: no failing check. */
  ready: boolean;
  checks: GateCheck[];
}

async function git(cwd: string, args: string[], timeout = 15_000): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout } = await execFileP("git", ["-C", cwd, ...args], { timeout, windowsHide: true });
    return { ok: true, out: stdout.trim() };
  } catch {
    return { ok: false, out: "" };
  }
}

/** A URL or path git can resolve from anywhere. no-mistakes refuses a relative origin, and its error does not say so. */
export function isAbsoluteRemote(url: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url) || /^[\w.-]+@[\w.-]+:/.test(url) || url.startsWith("/");
}

/**
 * Whether a checkout can be put through the no-mistakes gate, from the preconditions found in the M0 spike (docs/adapter-contracts.md 0.8):
 * `origin` must be an absolute URL or path, and origin must already have the default branch, because the trusted config is read from it.
 * The checks are read-only. The ls-remote one talks to the remote, so call this on demand rather than on every page load.
 */
export async function checkGateReadiness(project: Project, checkout: string): Promise<GateReadiness> {
  const checks: GateCheck[] = [];

  const origin = await git(checkout, ["remote", "get-url", "origin"]);
  if (!origin.ok || origin.out === "") {
    checks.push({ id: "origin-absolute", status: "fail", detail: "The checkout has no origin remote" });
  } else if (!isAbsoluteRemote(origin.out)) {
    checks.push({ id: "origin-absolute", status: "fail", detail: "origin is a relative path. no-mistakes needs an absolute URL or path" });
  } else {
    checks.push({ id: "origin-absolute", status: "pass", detail: "origin is an absolute URL or path" });
  }

  const branch = project.default_branch;
  const remoteHead = origin.ok ? await git(checkout, ["ls-remote", "origin", `refs/heads/${branch}`]) : { ok: false, out: "" };
  checks.push(
    remoteHead.ok && remoteHead.out !== ""
      ? { id: "default-branch-on-origin", status: "pass", detail: `origin has ${branch}` }
      : {
          id: "default-branch-on-origin",
          status: "fail",
          detail: remoteHead.ok
            ? `origin has no ${branch} branch yet. Push it first, because no-mistakes reads its trusted config from there`
            : "Could not reach origin to look for the default branch",
        },
  );

  const config = await git(checkout, ["cat-file", "-e", `origin/${branch}:.no-mistakes.yaml`]);
  checks.push(
    config.ok
      ? { id: "trusted-config", status: "pass", detail: `.no-mistakes.yaml is on origin/${branch}` }
      : {
          id: "trusted-config",
          status: "warn",
          detail: `No .no-mistakes.yaml on origin/${branch} (as last fetched). The gate falls back to detecting test and lint commands`,
        },
  );

  const gate = await git(checkout, ["remote", "get-url", "no-mistakes"]);
  checks.push(
    gate.ok
      ? { id: "gate-installed", status: "pass", detail: "The no-mistakes remote is set up in this checkout" }
      : { id: "gate-installed", status: "warn", detail: "The checkout is not initialised for no-mistakes yet" },
  );

  return { ready: !checks.some((c) => c.status === "fail"), checks };
}
