import type { GithubStatus, InitPreview, InitResult, Project } from "@factory/core";
import { useEffect, useState } from "react";
import { ActionDialog } from "./ActionDialog";
import { api, send } from "./api";
import { CodeText } from "./CodeText";
import { canInit, identityProblem, initIssues, ownerChoices, repoNameFrom, repoNameProblem } from "./git-ui";
import { errorMessage } from "./skills-ui";

/** The steps that turn a folder into a project, each as a dialog that says what it does and only does it on the button. */

const Mono = ({ children }: { children: string }) => <code className="break-all">{children}</code>;

// ---- put a folder under git ---------------------------------------------------------------------------------------------------

export function InitRepoDialog({ path, onDone, onClose }: { path: string; onDone(result: InitResult): void; onClose(): void }) {
  const [preview, setPreview] = useState<InitPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [identity, setIdentity] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    setPreview(null);
    setError(null);
    api<InitPreview>(`/api/git/init-preview?path=${encodeURIComponent(path)}`, abort.signal)
      .then(setPreview)
      .catch((err) => {
        if (!abort.signal.aborted) setError(errorMessage(err));
      });
    return () => abort.abort();
  }, [path, round]);

  const issues = preview ? initIssues(preview) : [];
  return (
    <>
      <ActionDialog
        title="Make this folder a git repository"
        confirmLabel="Make it a git repository"
        confirmDisabled={preview === null || !canInit(preview)}
        run={() => send<InitResult>("POST", "/api/git/init", { path, acknowledge: true })}
        onDone={onDone}
        onClose={onClose}
      >
        <p className="text-sm opacity-80">
          <Mono>{path}</Mono>
        </p>
        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            <span className="min-w-0 break-words">
              <CodeText text={error} />
            </span>
          </div>
        ) : preview === null ? (
          <div role="status" className="flex items-center gap-2 text-sm opacity-70">
            <span className="loading loading-spinner loading-xs" />
            Looking at the files
          </div>
        ) : (
          <>
            {preview.blocked === null ? (
              <>
                <p className="text-sm">
                  {preview.files} {preview.files === 1 ? "file" : "files"} would go into the first commit.
                  {preview.hasGitignore ? " What .gitignore leaves out is not counted." : " There is no .gitignore, so everything is counted, including things such as node_modules."}
                </p>
                {preview.unscanned > 0 ? (
                  <p className="text-xs opacity-70">
                    {preview.unscanned} {preview.unscanned === 1 ? "file is" : "files are"} binary, so {preview.unscanned === 1 ? "it was" : "they were"} not looked into for secrets.
                  </p>
                ) : null}
                {preview.sample.length > 0 ? (
                  <ul aria-label="Files that would be committed" className="max-h-32 overflow-y-auto rounded-box bg-base-200 p-2 font-mono text-xs">
                    {preview.sample.map((f) => (
                      <li key={f} className="break-all">
                        {f}
                      </li>
                    ))}
                    {preview.files > preview.sample.length ? <li className="opacity-60">and {preview.files - preview.sample.length} more</li> : null}
                  </ul>
                ) : null}
              </>
            ) : null}
            {issues.map((issue) => (
              <div key={issue.text} role="alert" className="alert alert-warning alert-soft text-sm">
                <div className="min-w-0 space-y-2">
                  <div className="break-words">{issue.text}</div>
                  {issue.needsIdentity ? (
                    <button type="button" className="btn btn-xs" onClick={() => setIdentity(true)}>
                      Set git name and email
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
            {preview.blocked === null && issues.length === 0 ? (
              <p className="text-sm opacity-80">
                It runs <code>git init</code> on a branch called main in this folder, then <code>git add -A</code> and one commit named First commit. Nothing leaves this machine.
              </p>
            ) : null}
          </>
        )}
      </ActionDialog>
      {identity ? (
        <IdentityDialog
          onClose={() => setIdentity(false)}
          onDone={() => {
            setIdentity(false);
            setRound((r) => r + 1);
          }}
        />
      ) : null}
    </>
  );
}

// ---- a private GitHub repository ----------------------------------------------------------------------------------------------

interface RepoCreated {
  owner: string;
  name: string;
  url: string;
}

export function CreateRepoDialog({ path, onDone, onClose }: { path: string; onDone(result: RepoCreated): void; onClose(): void }) {
  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [owner, setOwner] = useState("");
  const [name, setName] = useState(repoNameFrom(path));

  useEffect(() => {
    const abort = new AbortController();
    api<GithubStatus>("/api/github/owners", abort.signal)
      .then((s) => {
        setStatus(s);
        setOwner(ownerChoices(s)[0] ?? "");
      })
      .catch((err) => {
        if (!abort.signal.aborted) setError(errorMessage(err));
      });
    return () => abort.abort();
  }, []);

  const owners = status ? ownerChoices(status) : [];
  const nameProblem = repoNameProblem(name);
  return (
    <ActionDialog
      title="Create a private GitHub repository"
      confirmLabel="Create the repository"
      confirmDisabled={status === null || status.problem !== null || owner === "" || nameProblem !== null}
      run={() => send<RepoCreated>("POST", "/api/git/create-repo", { path, owner, name, acknowledge: true })}
      onDone={onDone}
      onClose={onClose}
    >
      {error ? (
        <div role="alert" className="alert alert-error text-sm">
          <span className="min-w-0 break-words">
            <CodeText text={error} />
          </span>
        </div>
      ) : status === null ? (
        <div role="status" className="flex items-center gap-2 text-sm opacity-70">
          <span className="loading loading-spinner loading-xs" />
          Asking the GitHub CLI who you are
        </div>
      ) : status.problem !== null ? (
        <div role="alert" className="alert alert-warning alert-soft text-sm">
          <span className="min-w-0 break-words">
            <CodeText text={status.problem} />
          </span>
        </div>
      ) : (
        <>
          <label className="flex flex-col gap-1">
            <span className="text-sm font-medium">Owner</span>
            <select className="select w-full" value={owner} onChange={(e) => setOwner(e.target.value)}>
              {owners.map((o) => (
                <option key={o} value={o}>
                  {o}
                  {o === status.login ? " (you)" : ""}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-sm font-medium">Name</span>
            <input className="input w-full font-mono text-sm" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} spellCheck={false} />
            <span className={`text-xs ${nameProblem ? "text-error" : "opacity-60"}`}>{nameProblem ?? `It will be ${owner}/${name}.`}</span>
          </label>
          <p className="text-sm opacity-80">
            This creates a private repository on GitHub under your sign-in, and adds it as <code>origin</code> of <Mono>{path}</Mono>. It is private, and nothing is pushed to it yet.
          </p>
        </>
      )}
    </ActionDialog>
  );
}

// ---- push the default branch --------------------------------------------------------------------------------------------------

export function PushDialog({ project, checkout, onDone, onClose }: { project: Project; checkout: string; onDone(result: { remote: string; branch: string; commits: number }): void; onClose(): void }) {
  return (
    <ActionDialog
      title={`Push ${project.default_branch} to origin`}
      confirmLabel={`Push ${project.default_branch}`}
      run={() => send<{ remote: string; branch: string; commits: number }>("POST", `/api/projects/${encodeURIComponent(project.name)}/git/push`, { acknowledge: true })}
      onDone={onDone}
      onClose={onClose}
    >
      <p className="text-sm opacity-80">
        This sends the commits of the branch <code>{project.default_branch}</code> in <Mono>{checkout}</Mono> to <Mono>{project.remote}</Mono>, and makes that the branch&apos;s upstream. It
        publishes those commits there.
      </p>
      <p className="text-sm opacity-80">It is never forced, and it only goes ahead when origin does not have that branch yet. No other branch is sent.</p>
    </ActionDialog>
  );
}

// ---- git name and email -------------------------------------------------------------------------------------------------------

export function IdentityDialog({ onDone, onClose }: { onDone(result: { name: string; email: string }): void; onClose(): void }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    api<{ name: string; email: string }>("/api/git/identity", abort.signal)
      .then((current) => {
        setName(current.name);
        setEmail(current.email);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!abort.signal.aborted) setLoaded(true);
      });
    return () => abort.abort();
  }, []);

  return (
    <ActionDialog
      title="Set your git name and email"
      confirmLabel="Save"
      confirmDisabled={!loaded || identityProblem(name, email) !== null}
      run={() => send<{ name: string; email: string }>("POST", "/api/git/identity", { name, email, acknowledge: true })}
      onDone={onDone}
      onClose={onClose}
    >
      <p className="text-sm opacity-80">
        git puts this name and email on every commit you make. This sets them in git&apos;s global settings, <code>~/.gitconfig</code>, so they apply to all your repositories, not only this one.
      </p>
      <label className="flex flex-col gap-1">
        <span className="text-sm font-medium">Name</span>
        <input className="input w-full" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} autoFocus />
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-sm font-medium">Email</span>
        <input className="input w-full" type="email" value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} spellCheck={false} />
        <span className="text-xs opacity-60">This is public in the commits you push.</span>
      </label>
    </ActionDialog>
  );
}

// ---- git's sign-in to GitHub --------------------------------------------------------------------------------------------------

export function CredentialsDialog({ onDone, onClose }: { onDone(result: { output: string }): void; onClose(): void }) {
  return (
    <ActionDialog
      title="Set up GitHub sign-in for git"
      confirmLabel="Set up sign-in"
      run={() => send<{ output: string }>("POST", "/api/git/credentials", { acknowledge: true })}
      onDone={onDone}
      onClose={onClose}
    >
      <p className="text-sm opacity-80">
        This runs <code>gh auth setup-git</code>. It makes the GitHub CLI git&apos;s way of signing in to github.com, in git&apos;s global settings, <code>~/.gitconfig</code>, so it applies to all your
        repositories. The GitHub CLI has to be signed in already.
      </p>
    </ActionDialog>
  );
}
