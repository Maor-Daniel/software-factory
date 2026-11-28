import type { SkillScope } from "@factory/core";
import { useState } from "react";
import { send } from "./api";
import { MarkdownEditor } from "./MarkdownView";
import { STARTER_BODY, errorMessage, skillNameProblem } from "./skills-ui";

interface Props {
  scope: SkillScope;
  /** What the form starts with. A skill the generator drafted lands here when the person wants to edit it by hand. */
  initial?: { name: string; description: string; body: string };
  /** The skill was made in the factory. */
  onCreated(name: string): void;
  /** The dialog is closed by whoever owns it. */
  onDone(): void;
}

/** Write a skill from scratch. It is made in the factory, and installing it is a separate step. */
export function NewSkillForm({ scope, initial, onCreated, onDone }: Props) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [body, setBody] = useState(initial?.body ?? STARTER_BODY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameProblem = skillNameProblem(name);
  const ready = name !== "" && nameProblem === null && description.trim() !== "" && body.trim() !== "";

  async function create() {
    setBusy(true);
    setError(null);
    try {
      await send("POST", "/api/skills", { scope, name, description, body });
      onCreated(name);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-1 pb-1">
        <label className="flex w-full flex-col gap-1">
          <span className="text-sm font-medium">Name</span>
          <input className={`input w-full font-mono ${nameProblem ? "input-error" : ""}`} placeholder="write-tests" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} autoFocus={initial === undefined} spellCheck={false} aria-invalid={nameProblem !== null} />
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
  );
}
