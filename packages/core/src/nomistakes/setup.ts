import { stat } from "node:fs/promises";
import path from "node:path";
import { type GateReadiness, checkGateReadiness } from "../gate";
import { FactoryError } from "../errors";
import type { GatePrep, PreflightCheck } from "../missions/types";
import type { Project } from "../schemas";
import type { FactoryHome } from "../home";
import { NoMistakesClient, socketPathProblem } from "./client";
import { GateDaemon } from "./daemon";

export interface GateSetupOptions {
  home: FactoryHome;
  client: NoMistakesClient;
  daemon: GateDaemon;
  /** Where Claude Code looks for skills. Workers run the gate through the `/no-mistakes` skill from there. */
  skillsDir: string;
  /** Where git's settings are read from, for the readiness checks. Defaults to the process environment. */
  gitEnv?: NodeJS.ProcessEnv;
}

/**
 * Gets a project's clone ready for the review gate: checks the preconditions found in the M0 spike, starts the factory's daemon,
 * and registers the clone with it. All of it happens in the factory's own clone, so the user's checkout is never touched.
 */
export class GateSetup implements GatePrep {
  constructor(private readonly opts: GateSetupOptions) {}

  async ensure(project: Project, projectDir: string): Promise<void> {
    if (project.delivery_mode !== "no-mistakes") return;

    // Look before doing anything: a doomed gate should stop here, before a worker is spent on it.
    const readiness = await checkGateReadiness(project, projectDir, { checkout: "factory-clone", env: this.opts.gitEnv });
    const failing = readiness.checks.filter((c) => c.status === "fail");
    if (failing.length > 0) {
      throw new FactoryError("mission-failed", `${project.name} cannot go through the no-mistakes gate yet. ${failing.map((c) => c.detail).join(". ")}`);
    }

    // The daemon comes first: `init` starts one itself otherwise, and on macOS that installs a launchd agent.
    await this.opts.daemon.ensure();
    if (readiness.checks.find((c) => c.id === "gate-installed")?.status !== "pass") await this.opts.client.init(projectDir);
  }

  /**
   * Gets a clone ready for the gate when a person asks for it, instead of when the first build starts. It does what `ensure` does, but a check that
   * fails is an answer and not an error: what the factory cannot fix is handed back for the person to see. Nothing is started while one fails.
   * `did` says what was done this time, and is empty when all of it was there already.
   */
  async prepare(project: Project, projectDir: string): Promise<{ installed: boolean; readiness: GateReadiness; did: string[] }> {
    const env = this.opts.gitEnv;
    const before = await checkGateReadiness(project, projectDir, { checkout: "factory-clone", env });
    if (before.checks.some((c) => c.status === "fail")) return { installed: false, readiness: before, did: [] };

    const did: string[] = [];
    if (!(await this.opts.daemon.running().catch(() => false))) {
      await this.opts.daemon.ensure();
      did.push("Started the factory's own no-mistakes daemon");
    }
    const ranInit = before.checks.find((c) => c.id === "gate-installed")?.status !== "pass";
    if (ranInit) await this.opts.client.init(projectDir);
    const readiness = await checkGateReadiness(project, projectDir, { checkout: "factory-clone", env });
    const installed = readiness.checks.find((c) => c.id === "gate-installed")?.status === "pass";
    // Said only when it can be seen: a tool that exits with success and registers nothing has not set anything up.
    if (ranInit && installed) did.push("Registered the clone with no-mistakes");
    return { installed, readiness, did };
  }

  async preflight(): Promise<PreflightCheck[]> {
    const { client, daemon, home, skillsDir } = this.opts;
    const checks: PreflightCheck[] = [];

    const version = await client.version();
    checks.push({
      id: "no-mistakes",
      ok: version !== null,
      required: false,
      detail: version
        ? `no-mistakes ${version} found`
        : "no-mistakes not found. Install it with `go install github.com/kunchenguid/no-mistakes/cmd/no-mistakes@latest`. Projects that use the gate need it",
    });
    if (version === null) return checks;

    const socket = socketPathProblem(home);
    if (socket) checks.push({ id: "gate-socket-path", ok: false, required: false, detail: socket });

    const up = await daemon.running().catch(() => false);
    checks.push({
      id: "gate-daemon",
      ok: up,
      required: false,
      detail: up ? "The no-mistakes daemon is running" : "The no-mistakes daemon is not running. The factory starts it when a build for a gated project is dispatched",
    });

    const skill = path.join(skillsDir, "no-mistakes", "SKILL.md");
    const hasSkill = await stat(skill).then((s) => s.isFile(), () => false);
    checks.push({
      id: "no-mistakes-skill",
      ok: hasSkill,
      required: false,
      detail: hasSkill
        ? "Workers have the /no-mistakes skill"
        : `Workers run the gate through the /no-mistakes skill, which is not in ${skillsDir}. Running \`no-mistakes init\` without --skip-user-skill in any repo installs it`,
    });
    return checks;
  }
}

/** The client, daemon and setup the server and the CLI both use, wired the same way. */
export function createGate(home: FactoryHome, opts: { env?: NodeJS.ProcessEnv; skillsDir: string }) {
  const client = new NoMistakesClient({ home, env: opts.env });
  const daemon = new GateDaemon({ home, client });
  return { client, daemon, setup: new GateSetup({ home, client, daemon, skillsDir: opts.skillsDir }) };
}
