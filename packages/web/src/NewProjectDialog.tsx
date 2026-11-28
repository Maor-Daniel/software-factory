import type { GithubStatus, NewProjectResult } from "@factory/core";
import { useEffect, useState } from "react";
import { ActionDialog } from "./ActionDialog";
import { api, send } from "./api";
import { CodeText } from "./CodeText";
import { FolderBrowser } from "./FolderBrowser";
import { IdentityDialog } from "./GitActionDialogs";
import { ownerChoices } from "./git-ui";
import { MAX_IDEA, ideaProblem, newProjectNameProblem, readParent, saveParent, startSteps } from "./new-project-ui";
import { browserLocal } from "./search-ui";
import { errorMessage } from "./skills-ui";

interface Props {
  onClose(): void;
  onStarted(result: NewProjectResult): void;
}

/**
 * Starts a project from nothing, for when there is no folder and no repository yet. It says each thing it will do, and does them in one go on the button.
 * If a step fails the dialog stays open with what was done, and pressing the button again carries on from there.
 */
export function NewProjectDialog({ onClose, onStarted }: Props) {
  const [name, setName] = useState("");
  const [parent, setParent] = useState(() => readParent(browserLocal()));
  const [browsing, setBrowsing] = useState(false);
  const [idea, setIdea] = useState("");
  const [owner, setOwner] = useState("");
  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [identity, setIdentity] = useState<boolean | null>(null);
  const [settingIdentity, setSettingIdentity] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    api<GithubStatus>("/api/github/owners", abort.signal)
      .then((s) => {
        setStatus(s);
        setOwner(ownerChoices(s)[0] ?? "");
      })
      .catch((err) => {
        if (!abort.signal.aborted) setStatusError(errorMessage(err));
      });
    api<{ name: string; email: string }>("/api/git/identity", abort.signal)
      .then((i) => setIdentity(i.name !== "" && i.email !== ""))
      .catch(() => setIdentity(true));
    return () => abort.abort();
  }, []);

  const nameProblem = name === "" ? null : newProjectNameProblem(name);
  const problem = ideaProblem(idea);
  const owners = status ? ownerChoices(status) : [];
  const ready = name !== "" && nameProblem === null && parent.trim() !== "" && owner !== "" && problem === null && status?.problem === null && identity === true;

  return (
    <>
      <ActionDialog
        title="Start a new project"
        confirmLabel="Start the project"
        confirmDisabled={!ready}
        run={() => send<NewProjectResult>("POST", "/api/projects/new", { name, parent: parent.trim(), owner, ...(idea.trim() !== "" ? { idea } : {}), acknowledge: true })}
        onDone={(result) => {
          saveParent(browserLocal(), parent.trim());
          onStarted(result);
        }}
        onClose={onClose}
      >
        <p className="text-sm opacity-80">For something that does not exist yet. There is no folder and no repository, so this makes both, and the project.</p>

        <label className="flex flex-col gap-1">
          <span className="text-sm font-medium">Name</span>
          <input className="input w-full" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} autoFocus spellCheck={false} />
          <span className={`text-xs ${nameProblem ? "text-error" : "opacity-60"}`}>{nameProblem ?? "It is the name of the folder, of the GitHub repository and of the project."}</span>
        </label>

        <div className="flex flex-col gap-1">
          <label htmlFor="new-project-parent" className="text-sm font-medium">
            Where the folder goes
          </label>
          <div className="flex gap-2">
            <input id="new-project-parent" className="input min-w-0 flex-1 font-mono text-sm" placeholder="/Users/you/code" value={parent} maxLength={4096} onChange={(e) => setParent(e.target.value)} spellCheck={false} />
            <button type="button" className="btn min-w-24" aria-expanded={browsing} aria-controls="new-project-folders" onClick={() => setBrowsing((b) => !b)}>
              {browsing ? "Hide" : "Browse"}
            </button>
          </div>
          <span className="text-xs opacity-60">An existing folder that is not a git checkout. The new folder is made inside it.</span>
        </div>
        {browsing ? (
          <div id="new-project-folders">
            <FolderBrowser
              anyFolder
              start={parent}
              onSelect={(chosen) => {
                setParent(chosen);
                setBrowsing(false);
              }}
            />
          </div>
        ) : null}

        {statusError ? (
          <div role="alert" className="alert alert-error text-sm">
            <span className="min-w-0 break-words">
              <CodeText text={statusError} />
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
          <label className="flex flex-col gap-1">
            <span className="text-sm font-medium">GitHub owner</span>
            <select className="select w-full" value={owner} onChange={(e) => setOwner(e.target.value)}>
              {owners.map((o) => (
                <option key={o} value={o}>
                  {o}
                  {o === status.login ? " (you)" : ""}
                </option>
              ))}
            </select>
          </label>
        )}

        {identity === false ? (
          <div role="alert" className="alert alert-warning alert-soft text-sm">
            <div className="min-w-0 space-y-2">
              <div>git has no name and email to make the first commit with.</div>
              <button type="button" className="btn btn-xs" onClick={() => setSettingIdentity(true)}>
                Set git name and email
              </button>
            </div>
          </div>
        ) : null}

        <label className="flex flex-col gap-1">
          <span className="text-sm font-medium">What is it for? (optional)</span>
          <textarea className="textarea w-full" rows={4} value={idea} maxLength={MAX_IDEA} onChange={(e) => setIdea(e.target.value)} />
          <span className={`text-xs ${problem ? "text-error" : "opacity-60"}`}>{problem ?? "It goes into the README, and is committed and pushed. Do not put a password or a key in it."}</span>
        </label>

        {ready ? (
          <div className="space-y-1 text-sm opacity-80">
            <div>Pressing the button does these, in order:</div>
            <ol className="list-decimal space-y-0.5 pl-5">
              {startSteps(owner, name, parent).map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
            <div>The repository is private. Nothing is forced.</div>
          </div>
        ) : null}
      </ActionDialog>
      {settingIdentity ? (
        <IdentityDialog
          onClose={() => setSettingIdentity(false)}
          onDone={() => {
            setSettingIdentity(false);
            setIdentity(true);
          }}
        />
      ) : null}
    </>
  );
}
