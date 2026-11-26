import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { FactoryError } from "../errors";
import type { GateReadiness } from "../gate";
import type { FactoryHome } from "../home";
import { projectCloneDir } from "../missions/firstmate/runner";
import { getLocalPaths } from "../projects";
import { serial } from "../queue";
import type { Project } from "../schemas";
import type { NoMistakesClient } from "./client";
import type { GateSetup } from "./setup";

const execFileP = promisify(execFile);

/** Where the clone that workers branch from comes from. The firstmate runner makes it. */
export interface ProjectClones {
  prepareClone(project: Project): Promise<string>;
}

export interface GateSetUpResult {
  /** The gate is set up in the factory's clone of the project. */
  installed: boolean;
  /** How ready the clone is now. A check that still fails is something only the person can fix. */
  readiness: GateReadiness;
  /** What was done this time, in words. Empty when it was all there already. */
  did: string[];
  /** The factory's clone. Never the person's own checkout. */
  clone: string;
}

/** What the server asks for. Tests replace it. */
export interface GateProjectSetup {
  setUp(project: Project): Promise<GateSetUpResult>;
}

export interface ProjectGateSetupOptions {
  home: FactoryHome;
  clones: ProjectClones;
  setup: GateSetup;
  client: NoMistakesClient;
  /** Where git's settings are read from. Defaults to the process environment. */
  gitEnv?: NodeJS.ProcessEnv;
}

/**
 * Sets a project's gate up when the person asks, instead of leaving it to the first build.
 * Everything happens in the factory's own clone and in its own no-mistakes home: the person's checkout and their git settings are never changed.
 * What the factory cannot fix without touching the checkout or its remote, such as a missing origin or a branch that was never pushed, is left as a failing
 * check for the person to see.
 */
export class ProjectGateSetup implements GateProjectSetup {
  constructor(private readonly opts: ProjectGateSetupOptions) {}

  setUp(project: Project): Promise<GateSetUpResult> {
    // Two clicks at once do it once.
    return serial(`gate-setup\0${this.opts.home.root}\0${project.name}`, () => this.run(project));
  }

  private async run(project: Project): Promise<GateSetUpResult> {
    const { home, clones, setup, client } = this.opts;
    if (project.delivery_mode !== "no-mistakes") {
      throw new FactoryError("project-invalid", `${project.name} uses the ${project.delivery_mode} delivery mode, which does not go through the gate`);
    }
    const checkout = (await getLocalPaths(home))[project.name];
    if (!checkout) throw new FactoryError("project-invalid", `${project.name} has no checkout on this machine`);
    if ((await client.version()) === null) {
      throw new FactoryError("gate-unavailable", "no-mistakes is not installed, or is not on the PATH of the factory. Install it with `go install github.com/kunchenguid/no-mistakes/cmd/no-mistakes@latest`");
    }

    const did: string[] = [];
    const clone = await this.makeClone(project, did);
    await this.copyIdentity(checkout, clone, did);
    const prepared = await setup.prepare(project, clone);
    did.push(...prepared.did);
    return { installed: prepared.installed, readiness: prepared.readiness, did, clone };
  }

  private async makeClone(project: Project, did: string[]): Promise<string> {
    const { home, clones } = this.opts;
    const existed = await stat(projectCloneDir(home, project.name)).then(() => true, () => false);
    const clone = await clones.prepareClone(project);
    if (!existed) did.push("Cloned your checkout into the factory's own folder");
    return clone;
  }

  /**
   * git needs a committer name and email for the gate's rebase. When the clone has none but the person's checkout does, for example from a setting kept
   * only in that repository, the clone gets a copy. Nothing is written when there is none to copy, because the factory does not invent an identity.
   */
  private async copyIdentity(checkout: string, clone: string, did: string[]): Promise<void> {
    const read = async (dir: string, key: string): Promise<string> => {
      try {
        const { stdout } = await execFileP("git", ["-C", dir, "config", key], { env: this.opts.gitEnv, timeout: 10_000, windowsHide: true });
        return stdout.trim();
      } catch {
        return "";
      }
    };
    const [cloneName, cloneEmail] = await Promise.all([read(clone, "user.name"), read(clone, "user.email")]);
    if (cloneName !== "" && cloneEmail !== "") return;
    const [name, email] = await Promise.all([read(checkout, "user.name"), read(checkout, "user.email")]);
    if (name === "" || email === "") return;
    await execFileP("git", ["-C", clone, "config", "user.name", name], { env: this.opts.gitEnv, timeout: 10_000, windowsHide: true });
    await execFileP("git", ["-C", clone, "config", "user.email", email], { env: this.opts.gitEnv, timeout: 10_000, windowsHide: true });
    did.push("Copied the git name and email from your checkout into the clone");
  }
}
