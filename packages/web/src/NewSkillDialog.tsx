import type { SkillScope } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { send } from "./api";
import { MarkdownEditor } from "./MarkdownView";
import { STARTER_BODY, errorMessage, scopeLabel, skillNameProblem } from "./skills-ui";

interface Props {
  scope: SkillScope;
  onClose(): void;
  /** The skill was made in the factory. */
  onCreated(name: string): void;
}

/** Write a skill from scratch. It is made in the factory, and installing it is a separate step. */
export function NewSkillDialog({ scope, onClose, onCreated }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState(STARTER_BODY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  const nameProblem = skillNameProblem(name);
  const ready = name !== "" && nameProblem === null && description.trim() !== "" && body.trim() !== "";

  async function create() {
    setBusy(true);
    setError(null);
    try {
      await send("POST", "/api/skills", { scope, name, description, body });
      onCreated(name);
      ref.current?.close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="new-skill-title" onClose={onClose}>
      <div className="modal-box flex max-h-[92vh] w-11/12 max-w-3xl flex-col gap-4 overflow-hidden">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="new-skill-title" className="text-xl font-bold">
              New skill
            </h2>
            <p className="text-sm opacity-70">
              Made in the factory, for <b>{scopeLabel(scope)}</b>. It is not installed until you install it.
            </p>
          </div>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              &#10005;
            </button>
          </form>
        </div>

        <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-1 pb-1">
          <label className="flex w-full flex-col gap-1">
            <span className="text-sm font-medium">Name</span>
            <input className={`input w-full font-mono ${nameProblem ? "input-error" : ""}`} placeholder="write-tests" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} autoFocus spellCheck={false} aria-invalid={nameProblem !== null} />
            <span className={`text-xs ${nameProblem ? "text-error" : "opacity-60"}`}>{nameProblem ?? "Becomes the folder name. Letters, digits, dots, dashes and underscores."}</span>
          </label>

          <label className="flex w-full flex-col gap-1">
            <span className="text-sm font-medium">When should the agent use it?</span>
            <textarea className="textarea textarea-bordered h-20 w-full" placeholder="Use when asked to add tests to a project, or when a change has none." value={description} maxLength={2000} onChange={(e) => setDescription(e.target.value)} />
            <span className="text-xs opacity-60">This is the line the agent reads to decide whether the skill applies, so say when, not only what.</span>
          </label>

          <div className="flex flex-col gap-1">
            <span className="text-sm font-medium">Instructions</span>
            <MarkdownEditor value={body} onChange={setBody} label="Instructions" startEditing />
          </div>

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
          <button type="button" className="btn btn-sm btn-primary" disabled={busy || !ready} onClick={() => void create()}>
            {busy ? <span className="loading loading-spinner loading-xs" /> : null}
            Create skill
          </button>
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
