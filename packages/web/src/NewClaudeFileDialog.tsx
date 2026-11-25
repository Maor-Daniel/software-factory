import type { ItemKind } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { send } from "./api";
import { KIND_LABEL, NEW_FILE_STARTER, newFileNameProblem, newFileWhere } from "./claude-ui";
import { MarkdownEditor } from "./MarkdownView";
import { errorMessage } from "./skills-ui";

interface Props {
  /** Kinds that can be made now. CLAUDE.md is left out when the account or the factory already has one. */
  kinds: ItemKind[];
  onClose(): void;
  /** The file was written in the factory. */
  onCreated(id: string, name: string): void;
}

const HELP: Record<ItemKind, string> = {
  agent: "A helper that Claude hands work to. It is chosen from its description.",
  command: "A prompt you run by typing / and its name.",
  "claude-md": "Instructions Claude reads in every session, for every project.",
};

/** Write a new agent, command or CLAUDE.md. It is made in the factory, and installing it into the account is a separate step. */
export function NewClaudeFileDialog({ kinds, onClose, onCreated }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [kind, setKind] = useState<ItemKind>(kinds[0] ?? "agent");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState<string>(NEW_FILE_STARTER[kinds[0] ?? "agent"]);
  const [touchedBody, setTouchedBody] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  function pick(next: ItemKind) {
    setKind(next);
    setError(null);
    // The starter text follows the kind, until the person has written something of their own.
    if (!touchedBody) setBody(NEW_FILE_STARTER[next]);
  }

  const nameProblem = newFileNameProblem(kind, name);
  const needsName = kind !== "claude-md";
  const needsDescription = kind === "agent";
  const ready = (!needsName || (name !== "" && nameProblem === null)) && (!needsDescription || description.trim() !== "") && body.trim() !== "";

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const res = await send<{ id: string }>("POST", "/api/claude/item", { kind, name: needsName ? name : "", ...(kind === "claude-md" ? {} : { description }), body });
      onCreated(res.id, needsName ? name : "CLAUDE.md");
      ref.current?.close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="new-claude-title" onClose={onClose}>
      <div className="modal-box flex max-h-[92vh] w-11/12 max-w-3xl flex-col gap-4 overflow-hidden">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="new-claude-title" className="text-xl font-bold">
              New file for the Claude account
            </h2>
            <p className="text-sm opacity-70">Written in the factory. It reaches the account when you install it.</p>
          </div>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              &#10005;
            </button>
          </form>
        </div>

        <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-1 pb-1">
          <fieldset className="flex flex-wrap gap-2">
            <legend className="sr-only">What to make</legend>
            {kinds.map((k) => (
              <label key={k} className={`flex cursor-pointer items-center gap-2 rounded-box border px-3 py-2 text-sm ${kind === k ? "border-primary bg-primary/10" : "border-base-300"}`}>
                <input type="radio" name="kind" className="radio radio-sm radio-primary" checked={kind === k} onChange={() => pick(k)} />
                <span>
                  <span className="font-medium">{k === "claude-md" ? "CLAUDE.md" : KIND_LABEL[k]}</span>
                  <span className="block text-xs opacity-60">{HELP[k]}</span>
                </span>
              </label>
            ))}
          </fieldset>

          {needsName ? (
            <label className="flex w-full flex-col gap-1">
              <span className="text-sm font-medium">Name</span>
              <input
                className={`input w-full font-mono ${nameProblem ? "input-error" : ""}`}
                placeholder={kind === "agent" ? "test-writer" : "frontend/run-tests"}
                value={name}
                maxLength={400}
                onChange={(e) => setName(e.target.value)}
                autoFocus
                spellCheck={false}
                aria-invalid={nameProblem !== null}
              />
              <span className={`text-xs ${nameProblem ? "text-error" : "opacity-60"}`}>
                {nameProblem ?? (
                  <>
                    Saved as <code>{newFileWhere(kind, name)}</code>
                    {kind === "command" ? ". A / puts it in a folder." : "."}
                  </>
                )}
              </span>
            </label>
          ) : null}

          {kind !== "claude-md" ? (
            <label className="flex w-full flex-col gap-1">
              <span className="text-sm font-medium">{kind === "agent" ? "When should Claude use it?" : "What does it do?"}</span>
              <textarea
                className="textarea textarea-bordered h-20 w-full"
                placeholder={kind === "agent" ? "Use when asked to add tests to a project." : "Runs the tests and shows what failed."}
                value={description}
                maxLength={2000}
                onChange={(e) => setDescription(e.target.value)}
              />
              <span className="text-xs opacity-60">{kind === "agent" ? "Claude reads this line to decide when to hand work to the agent, so say when, not only what." : "Optional. It is shown beside the command when you type /."}</span>
            </label>
          ) : null}

          <div className="flex flex-col gap-1">
            <span className="text-sm font-medium">{kind === "agent" ? "Instructions" : kind === "command" ? "Prompt" : "Text"}</span>
            <MarkdownEditor
              key={kind}
              value={body}
              onChange={(v) => {
                setTouchedBody(true);
                setBody(v);
              }}
              label="Text of the new file"
              startEditing
            />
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
            Create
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
