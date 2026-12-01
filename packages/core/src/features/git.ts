import { FactoryError } from "../errors";
import { type Run, runCommand } from "../run-command";

export interface RepoState {
  commit: string;
  branch: string;
  /** `git status --porcelain`, so two states can be compared and any change to the working tree is seen. */
  status: string;
}

/** HEAD, branch and working tree state of a checkout. Only reads. */
export async function repoState(checkout: string, exec: Run = runCommand): Promise<RepoState> {
  const git = (args: string[]) => exec("git", ["-C", checkout, ...args], { timeoutMs: 30_000 });
  const head = await git(["rev-parse", "HEAD"]);
  if (head.code !== 0) throw new FactoryError("features-unavailable", `${checkout} is not a git checkout with a commit (${head.stderr.trim().slice(0, 200) || `exit ${head.code}`})`);
  const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  const status = await git(["status", "--porcelain", "--untracked-files=all"]);
  if (status.code !== 0) throw new FactoryError("features-unavailable", `git status failed in ${checkout}`);
  return { commit: head.stdout.trim(), branch: branch.stdout.trim(), status: status.stdout };
}

/** Fails when a run changed the checkout, in any way: a new commit, another branch or a changed file. */
export function assertUnchanged(before: RepoState, after: RepoState): void {
  if (before.commit !== after.commit || before.branch !== after.branch || before.status !== after.status) {
    throw new FactoryError("features-invalid", "The checkout changed while the review ran. The review reads code and never changes it, so this run was thrown away: check `git status` in the project");
  }
}
