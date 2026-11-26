import type { GateFix, GithubStatus, InitPreview } from "@factory/core";

/** How the git and GitHub steps are shown. Everything here is pure, so it can be tested without a browser. */

/** The button for a step. A push names the branch it pushes, because that is what the person is agreeing to. */
export function fixLabel(fix: GateFix, branch: string): string {
  switch (fix) {
    case "create-repo":
      return "Create a private GitHub repo";
    case "push-branch":
      return `Push ${branch} to origin`;
    case "set-identity":
      return "Set git name and email";
    case "setup-credentials":
      return "Set up GitHub sign-in";
  }
}

/** The result of a step, with which step it was, so that what to tell the person can be worked out from it alone. */
export type FixResult =
  | { fix: "create-repo"; result: { owner: string; name: string; url: string } }
  | { fix: "push-branch"; result: { remote: string; branch: string; commits: number } }
  | { fix: "set-identity"; result: { name: string; email: string } }
  | { fix: "setup-credentials"; result: { output: string } };

/** What to say once a step is done, including what is still left for the person to do when there is something. */
export function doneText(done: FixResult): string {
  switch (done.fix) {
    case "create-repo":
      return `Created the private repository ${done.result.owner}/${done.result.name} and added it as origin. Nothing is pushed yet.`;
    case "push-branch":
      return `Pushed ${done.result.branch} to origin: ${done.result.commits} ${done.result.commits === 1 ? "commit" : "commits"}.`;
    case "set-identity":
      return "Saved your git name and email.";
    case "setup-credentials":
      return "Set up GitHub sign-in for git.";
  }
}

/** The name a repository gets by default: the folder's name, with anything GitHub does not allow in a name turned into a dash. */
export function repoNameFrom(folder: string): string {
  const last = folder.split("/").filter((p) => p !== "").pop() ?? "";
  const name = last.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").replace(/-+$/, "").slice(0, 100);
  return name;
}

/** Why a repository name cannot be used, or null. The same rule the server applies. */
export function repoNameProblem(name: string): string | null {
  return /^[A-Za-z0-9._-]{1,100}$/.test(name) && name !== "." && name !== ".."
    ? null
    : "A repository name has letters, digits, dots, dashes and underscores, up to 100 of them.";
}

/** Why a git name and email cannot be used, or null. The same rule the server applies. */
export function identityProblem(name: string, email: string): string | null {
  const n = name.trim();
  const e = email.trim();
  if (n === "" || n.length > 100 || /[\u0000-\u001f\u007f]/.test(n)) return "Give a name of 1 to 100 characters, with no control characters.";
  if (e.length > 254 || /[\u0000-\u001f\u007f]/.test(e) || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(e)) return "Give an email address such as you@example.com.";
  return null;
}

/** The accounts a repository can be created under: the person's own first, then their organisations. */
export function ownerChoices(status: Pick<GithubStatus, "login" | "orgs">): string[] {
  return status.login === null ? [] : [status.login, ...status.orgs.filter((o) => o !== status.login)];
}

export interface InitIssue {
  text: string;
  /** What is missing is the git name and email, which the screen can set. */
  needsIdentity?: boolean;
  /** It stops the first commit. A warning that does not is only something to know before going ahead. */
  blocking: boolean;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What stops a folder from being put under git, in the order a person would fix it. Empty when nothing does. */
export function initIssues(p: Pick<InitPreview, "blocked" | "tooMany" | "limit" | "big" | "nested" | "findings" | "identity" | "identityMaybe">): InitIssue[] {
  if (p.blocked !== null) return [{ text: p.blocked, blocking: true }];
  const issues: InitIssue[] = [];
  if (p.tooMany) issues.push({ text: `There are more than ${p.limit} files to commit, which is too many. Add a .gitignore for what should stay out, such as node_modules, then try again.`, blocking: true });
  if (p.big.length > 0) {
    issues.push({ text: `${plural(p.big.length, "file is", "files are")} too big for GitHub: ${p.big.slice(0, 3).join(", ")}. Add ${p.big.length === 1 ? "it" : "them"} to .gitignore, then try again.`, blocking: true });
  }
  if (p.nested.length > 0) {
    const them = p.nested.length === 1 ? "it" : "them";
    issues.push({
      text: `${plural(p.nested.length, "folder inside is", "folders inside are")} a git repository of its own: ${p.nested.slice(0, 3).join(", ")}. git would keep only an empty link to ${them}, and none of the files. Move ${them} out, or add ${them} to .gitignore, then try again.`,
      blocking: true,
    });
  }
  if (p.findings.length > 0) {
    // Two rules that match the same line are one place.
    const places = new Map<string, string[]>();
    for (const f of p.findings) places.set(`${f.path}\0${f.line}`, [...(places.get(`${f.path}\0${f.line}`) ?? []), f.rule]);
    const where = [...places].map(([key, rules]) => {
      const [path, line] = key.split("\0");
      return `${path} line ${line} (${rules.join(", ")})`;
    });
    const files = new Set(p.findings.map((f) => f.path)).size;
    issues.push({ text: `Something that looks like a secret was found in ${plural(files, "file", "files")}: ${where.slice(0, 5).join(", ")}${where.length > 5 ? " and more" : ""}. Remove it, or add the file to .gitignore, then try again.`, blocking: true });
  }
  if (!p.identity) {
    // A rule in git's settings may add one inside a repository, for a work folder for example. Then this is only a warning, and the first commit says if it was not so.
    issues.push(
      p.identityMaybe
        ? { text: "git shows no name and email for this folder yet, but your git settings add them for some folders. If they apply to this one, go ahead. Otherwise set them first.", needsIdentity: true, blocking: false }
        : { text: "git has no name and email to make the first commit with.", needsIdentity: true, blocking: true },
    );
  }
  return issues;
}

/** The first commit can be made as it is: nothing that stops it is left. A warning does not stop it. */
export const canInit = (p: Parameters<typeof initIssues>[0]): boolean => initIssues(p).every((i) => !i.blocking);
