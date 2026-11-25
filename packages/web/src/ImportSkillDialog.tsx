import type { FoundSkill, GithubImportResult, SkillScope } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { send } from "./api";
import { canImportFound, errorMessage, foundDetail, importSummary, scopeLabel } from "./skills-ui";

interface Props {
  scope: SkillScope;
  onClose(): void;
  /** Something was brought into the factory. Said in a sentence for the page behind the dialog. */
  onImported(summary: string): void;
}

type Tab = "github" | "folder";

/** Bring skills into the factory from a public GitHub repository or from a folder on this machine. Nothing is installed. */
export function ImportSkillDialog({ scope, onClose, onImported }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<Tab>("github");
  const [source, setSource] = useState("");
  const [folder, setFolder] = useState("");
  const [found, setFound] = useState<FoundSkill[] | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState<"look" | "import" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  const body = { scope, source: source.trim() };

  async function look() {
    setBusy("look");
    setError(null);
    setFound(null);
    setChosen(new Set());
    try {
      const res = await send<{ found: FoundSkill[] }>("POST", "/api/skills/github/discover", body);
      setFound(res.found);
      // A repository with a single skill that can be taken has that skill chosen already.
      const takeable = res.found.filter(canImportFound);
      if (takeable.length === 1) setChosen(new Set([takeable[0]?.name as string]));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function importChosen() {
    setBusy("import");
    setError(null);
    try {
      const res = await send<GithubImportResult>("POST", "/api/skills/github/import", { ...body, names: [...chosen] });
      onImported(importSummary(res));
      if (res.imported.length > 0) ref.current?.close();
      else setError(importSummary(res));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function importFolder() {
    setBusy("import");
    setError(null);
    try {
      const res = await send<{ name: string; files: number }>("POST", "/api/skills/import-folder", { scope, path: folder.trim() });
      onImported(`Imported ${res.name} (${res.files} ${res.files === 1 ? "file" : "files"}).`);
      ref.current?.close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const takeable = (found ?? []).filter(canImportFound);

  return (
    <dialog ref={ref} className="modal" aria-labelledby="import-skill-title" onClose={onClose}>
      <div className="modal-box flex max-h-[92vh] w-11/12 max-w-2xl flex-col gap-4 overflow-hidden">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="import-skill-title" className="text-xl font-bold">
              Add skills
            </h2>
            <p className="text-sm opacity-70">
              They go into the factory, for <b>{scopeLabel(scope)}</b>. Nothing is installed or run.
            </p>
          </div>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              &#10005;
            </button>
          </form>
        </div>

        <div role="tablist" className="tabs tabs-border">
          <button type="button" role="tab" aria-selected={tab === "github"} className={`tab px-2 sm:px-3 ${tab === "github" ? "tab-active" : ""}`} onClick={() => (setTab("github"), setError(null))}>
            From GitHub
          </button>
          <button type="button" role="tab" aria-selected={tab === "folder"} className={`tab px-2 sm:px-3 ${tab === "folder" ? "tab-active" : ""}`} onClick={() => (setTab("folder"), setError(null))}>
            From a folder
          </button>
        </div>

        <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-1 pb-1">
          {tab === "github" ? (
            <>
              <label className="flex w-full flex-col gap-1">
                <span className="text-sm font-medium">Repository</span>
                <div className="flex gap-2">
                  <input
                    className="input w-full"
                    placeholder="owner/name, or https://github.com/owner/name"
                    value={source}
                    maxLength={300}
                    onChange={(e) => (setSource(e.target.value), setFound(null))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && source.trim() !== "" && busy === null) void look();
                    }}
                    autoFocus
                    spellCheck={false}
                  />
                  <button type="button" className="btn btn-sm self-center" disabled={busy !== null || source.trim() === ""} onClick={() => void look()}>
                    {busy === "look" ? <span className="loading loading-spinner loading-xs" /> : null}
                    Look for skills
                  </button>
                </div>
                <span className="text-xs opacity-60">
                  A public repository on github.com. A link to a branch or folder, like <code>.../tree/main/skills</code>, looks only there.
                </span>
              </label>

              {found !== null && found.length === 0 ? <p className="rounded-box bg-base-200 p-4 text-center text-sm">No skills found in that repository. A skill is a folder with a SKILL.md in it.</p> : null}

              {found !== null && found.length > 0 ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium">
                      {found.length} {found.length === 1 ? "skill" : "skills"} found
                    </span>
                    {takeable.length > 1 ? (
                      <button type="button" className="btn btn-xs btn-ghost" onClick={() => setChosen(chosen.size === takeable.length ? new Set() : new Set(takeable.map((f) => f.name)))}>
                        {chosen.size === takeable.length ? "Choose none" : "Choose all"}
                      </button>
                    ) : null}
                  </div>
                  <ul className="divide-y divide-base-200 rounded-box border border-base-300">
                    {found.map((f) => {
                      const can = canImportFound(f);
                      return (
                        <li key={f.path} className="p-3">
                          <label className={`flex items-start gap-3 ${can ? "cursor-pointer" : "opacity-60"}`}>
                            <input
                              type="checkbox"
                              className="checkbox checkbox-sm mt-0.5 shrink-0"
                              disabled={!can}
                              checked={chosen.has(f.name)}
                              onChange={(e) => {
                                const next = new Set(chosen);
                                if (e.target.checked) next.add(f.name);
                                else next.delete(f.name);
                                setChosen(next);
                              }}
                            />
                            <span className="min-w-0 space-y-0.5">
                              <span className="flex flex-wrap items-center gap-2">
                                <span className="font-medium">{f.name || f.path}</span>
                                {f.exists ? <span className="badge badge-sm badge-ghost">Already in the factory</span> : null}
                              </span>
                              {f.description ? <span className="block text-sm opacity-80">{f.description}</span> : null}
                              <span className="block text-xs opacity-60">{foundDetail(f)}</span>
                              {f.problems.length > 0 ? <span className="block text-xs text-warning">Cannot be imported: {f.problems.join(", ")}</span> : null}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                  <label className="flex cursor-pointer items-start gap-2 text-sm">
                    <input type="checkbox" className="checkbox checkbox-sm mt-0.5" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
                    <span>
                      These are instructions, and sometimes scripts, written by someone else. I will read them in the factory before I install them.
                    </span>
                  </label>
                </div>
              ) : null}
            </>
          ) : (
            <label className="flex w-full flex-col gap-1">
              <span className="text-sm font-medium">Folder of the skill</span>
              <input
                className="input w-full font-mono text-sm"
                placeholder="/Users/you/skills/my-skill"
                value={folder}
                maxLength={4096}
                onChange={(e) => setFolder(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && folder.trim() !== "" && busy === null) void importFolder();
                }}
                autoFocus
                spellCheck={false}
              />
              <span className="text-xs opacity-60">
                The full path, or one that starts with <code>~/</code>, of a folder that has a SKILL.md in it. It is copied, and the folder itself is not changed.
              </span>
            </label>
          )}

          {error ? (
            <div role="alert" className="alert alert-error text-sm">
              {error}
            </div>
          ) : null}
        </div>

        <div className="modal-action mt-0">
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-ghost">
              Cancel
            </button>
          </form>
          {tab === "github" ? (
            <button type="button" className="btn btn-sm btn-primary" disabled={busy !== null || chosen.size === 0 || !understood} onClick={() => void importChosen()}>
              {busy === "import" ? <span className="loading loading-spinner loading-xs" /> : null}
              Add {chosen.size === 0 ? "skills" : chosen.size === 1 ? "1 skill" : `${chosen.size} skills`}
            </button>
          ) : (
            <button type="button" className="btn btn-sm btn-primary" disabled={busy !== null || folder.trim() === ""} onClick={() => void importFolder()}>
              {busy === "import" ? <span className="loading loading-spinner loading-xs" /> : null}
              Add skill
            </button>
          )}
        </div>
      </div>
      <form method="dialog" className="modal-backdrop">
        <button type="submit" aria-label="Close dialog">
          close
        </button>
      </form>
    </dialog>
  );
}
