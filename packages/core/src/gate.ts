import { runCommand } from "./run-command";
import type { Project } from "./schemas";

/** A step the screen can do for the person, which is what fixes the check it is attached to. */
export type GateFix = "create-repo" | "push-branch" | "set-identity" | "setup-credentials";

export interface GateCheck {
  id: "origin-absolute" | "default-branch-on-origin" | "trusted-config" | "committer-identity" | "push-credentials" | "gate-installed";
  status: "pass" | "warn" | "fail";
  detail: string;
  /** Set when a step the screen offers fixes this. Left out when only the person can decide what to do. */
  fix?: GateFix;
}

/** The GitHub CLI sets up git's sign-in for github.com, so that is the only address it can fix. */
export function credentialFix(origin: string): GateFix | undefined {
  return /^https?:\/\/(?:[^@/]+@)?github\.com\//i.test(origin) ? "setup-credentials" : undefined;
}

export interface GateReadiness {
  /** The repo can be gated: no failing check. */
  ready: boolean;
  checks: GateCheck[];
}

/**
 * Runs git in a checkout. It may be asked about a remote, so it is told never to stop and ask for a name or password, and it has no terminal to ask on.
 * Without that, a check of a remote that wants a sign-in would put a prompt in the terminal the factory was started from.
 */
async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, timeout = 15_000): Promise<{ ok: boolean; out: string }> {
  const res = await runCommand("git", ["-C", cwd, ...args], { env: { ...(env ?? process.env), GIT_TERMINAL_PROMPT: "0" }, timeoutMs: timeout });
  return { ok: res.code === 0, out: res.stdout.trim() };
}

/** A URL or path git can resolve from anywhere. no-mistakes refuses a relative origin, and its error does not say so. */
export function isAbsoluteRemote(url: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url) || /^[\w.-]+@[\w.-]+:/.test(url) || url.startsWith("/");
}

export interface GateReadinessOptions {
  /** Where git settings are read from. Defaults to the process environment. */
  env?: NodeJS.ProcessEnv;
  /**
   * Which checkout is being looked at. The factory sets the gate up in its own clone when a build starts,
   * so "the gate is installed" is only a requirement there, and in the user's own checkout it is just information.
   */
  checkout?: "factory-clone" | "user-checkout";
}

/**
 * Whether a checkout can be put through the no-mistakes gate, from the preconditions found in the M0 spike (docs/adapter-contracts.md section 0):
 * `origin` must be an absolute URL or path (0.8), origin must already have the default branch because the trusted config is read from it (0.8),
 * git needs a committer identity or the rebase step fails (0.10), and an https origin needs a credential helper so the push step can sign in (0.9).
 * The checks are read-only. The ls-remote one talks to the remote, so call this on demand rather than on every page load.
 */
export async function checkGateReadiness(project: Project, checkout: string, opts: GateReadinessOptions = {}): Promise<GateReadiness> {
  const checks: GateCheck[] = [];
  const env = opts.env;

  const origin = await git(checkout, ["remote", "get-url", "origin"], env);
  if (!origin.ok || origin.out === "") {
    checks.push({ id: "origin-absolute", status: "fail", detail: "The checkout has no origin remote. Add one with `git remote add origin <address of the repository on GitHub>`", fix: "create-repo" });
  } else if (!isAbsoluteRemote(origin.out)) {
    checks.push({ id: "origin-absolute", status: "fail", detail: "origin is a relative path. no-mistakes needs an absolute URL or path. Change it with `git remote set-url origin <absolute address>`" });
  } else {
    checks.push({ id: "origin-absolute", status: "pass", detail: "origin is an absolute URL or path" });
  }

  const branch = project.default_branch;
  const remoteHead = origin.ok ? await git(checkout, ["ls-remote", "origin", `refs/heads/${branch}`], env) : { ok: false, out: "" };
  checks.push(
    remoteHead.ok && remoteHead.out !== ""
      ? { id: "default-branch-on-origin", status: "pass", detail: `origin has ${branch}` }
      : {
          id: "default-branch-on-origin",
          status: "fail",
          detail: remoteHead.ok
            ? `origin has no ${branch} branch yet. Push it first with \`git push -u origin ${branch}\`, because no-mistakes reads its trusted config from there`
            : "Could not reach origin to look for the default branch",
          ...(remoteHead.ok ? { fix: "push-branch" as const } : {}),
        },
  );

  const config = await git(checkout, ["cat-file", "-e", `origin/${branch}:.no-mistakes.yaml`], env);
  checks.push(
    config.ok
      ? { id: "trusted-config", status: "pass", detail: `.no-mistakes.yaml is on origin/${branch}` }
      : {
          id: "trusted-config",
          status: "warn",
          detail: `No .no-mistakes.yaml on origin/${branch} (as last fetched). The gate falls back to detecting test and lint commands`,
        },
  );

  const [name, email] = await Promise.all([git(checkout, ["config", "user.name"], env), git(checkout, ["config", "user.email"], env)]);
  checks.push(
    name.out !== "" && email.out !== ""
      ? { id: "committer-identity", status: "pass", detail: "git has a committer name and email" }
      : {
          id: "committer-identity",
          status: "fail",
          detail: "git has no committer name and email, and the gate's rebase step fails without them. Set them with `git config --global user.name \"Your Name\"` and `git config --global user.email you@example.com`",
          fix: "set-identity",
        },
  );

  if (origin.ok && /^https?:\/\//i.test(origin.out)) {
    const helper = await git(checkout, ["config", "--get-urlmatch", "credential.helper", origin.out], env);
    checks.push(
      helper.ok && helper.out !== ""
        ? { id: "push-credentials", status: "pass", detail: "git has a credential helper for origin" }
        : {
            id: "push-credentials",
            status: "warn",
            detail: "git has no credential helper for origin, so the gate's push step may not be able to sign in on its own. If you use the GitHub CLI, `gh auth setup-git` sets one up",
            ...(credentialFix(origin.out) ? { fix: credentialFix(origin.out) } : {}),
          },
    );
  } else {
    checks.push({ id: "push-credentials", status: "pass", detail: "origin is not an http URL, so the push needs no credential helper" });
  }

  const gate = await git(checkout, ["remote", "get-url", "no-mistakes"], env);
  if (gate.ok) {
    checks.push({ id: "gate-installed", status: "pass", detail: "The no-mistakes remote is set up in this checkout" });
  } else if (opts.checkout === "factory-clone") {
    checks.push({ id: "gate-installed", status: "warn", detail: "The factory has not set the gate up in its clone yet. It does that when the first build starts" });
  } else {
    checks.push({ id: "gate-installed", status: "warn", detail: "Not set up in your checkout. The factory sets the gate up in its own clone when a build starts" });
  }

  return { ready: !checks.some((c) => c.status === "fail"), checks };
}
