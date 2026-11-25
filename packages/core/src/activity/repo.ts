/** A GitHub repository, as `gh --repo` names it. */
export interface GithubRepo {
  owner: string;
  name: string;
}

/** GitHub's own rules for these names, which also keep a value from being read as an option or a path. */
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/**
 * The GitHub repository a project's remote URL points at, or null for a remote that is not on github.com.
 * Projects are identified by their remote, so this is how a project finds its repository on any machine.
 * Other hosts are not read, because `gh` is only asked about github.com.
 */
export function parseGithubRepo(remote: string): GithubRepo | null {
  const text = remote.trim();
  const m =
    /^https:\/\/(?:[^/@\s]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(text) ??
    /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(text);
  if (!m) return null;
  const owner = m[1] as string;
  const name = m[2] as string;
  return OWNER.test(owner) && NAME.test(name) ? { owner, name } : null;
}

export const repoSlug = (repo: GithubRepo): string => `${repo.owner}/${repo.name}`;

/** The address of a run. It is built here from the run's id and never taken from what GitHub printed, so a link can only ever go to the repository's own runs. */
export function runUrl(repo: GithubRepo, id: number): string {
  return `https://github.com/${repo.owner}/${repo.name}/actions/runs/${id}`;
}

export function pullUrl(repo: GithubRepo, number: number): string {
  return `https://github.com/${repo.owner}/${repo.name}/pull/${number}`;
}
