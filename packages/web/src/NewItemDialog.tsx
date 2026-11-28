import type { Inventory, ItemView, Project, Reference } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { KIND_LABEL } from "./references-ui";
import { errorMessage } from "./skills-ui";

interface Props {
  projects: Project[];
  defaultProject: string;
  onClose(): void;
  onCreated(id: string): void;
  /** A start for the form, when the item comes from somewhere else, such as a workspace entry. */
  prefill?: { title: string; idea: string; references: string[] };
}

export function NewItemDialog({ projects, defaultProject, onClose, onCreated, prefill }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [project, setProject] = useState(defaultProject || projects[0]?.name || "");
  const [title, setTitle] = useState(prefill?.title ?? "");
  const [idea, setIdea] = useState(prefill?.idea ?? "");
  const [references, setReferences] = useState<Reference[]>([]);
  const [skills, setSkills] = useState<string[]>([]);
  const [pickedRefs, setPickedRefs] = useState<string[]>(prefill?.references ?? []);
  const [pickedSkills, setPickedSkills] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  useEffect(() => {
    api<{ references: Reference[] }>("/api/references")
      .then((r) => setReferences(r.references))
      .catch(() => undefined);
  }, []);

  // Skills the factory manages for this project or globally, which a worker can be told to follow.
  useEffect(() => {
    api<Inventory>("/api/skills")
      .then((inv) => {
        const names = inv.rows
          .filter((r) => r.source === "factory" && r.valid && (r.scope.kind === "global" || r.scope.project === project))
          .map((r) => r.name);
        setSkills([...new Set(names)].sort());
        setPickedSkills((picked) => picked.filter((n) => names.includes(n)));
      })
      .catch(() => undefined);
  }, [project]);

  const toggle = (list: string[], set: (v: string[]) => void, value: string) =>
    set(list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const view = await send<ItemView>("POST", "/api/items", { project, title, idea, references: pickedRefs, skills: pickedSkills });
      onCreated(view.item.id);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="new-item-title" onClose={onClose}>
      <form className="modal-box flex max-h-[90vh] w-11/12 max-w-2xl flex-col gap-4 overflow-y-auto" onSubmit={(e) => void submit(e)}>
        <h2 id="new-item-title" className="text-xl font-bold">
          New item
        </h2>

        <label className="form-control w-full">
          <span className="mb-1 block text-sm font-medium">Project</span>
          <select className="select w-full" value={project} onChange={(e) => setProject(e.target.value)} required>
            {projects.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
          </select>
        </label>

        <label className="form-control w-full">
          <span className="mb-1 block text-sm font-medium">Title</span>
          <input className="input w-full" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder="Add OAuth login" required />
        </label>

        <label className="form-control w-full">
          <span className="mb-1 block text-sm font-medium">What should be built?</span>
          <textarea
            className="textarea h-36 w-full"
            value={idea}
            onChange={(e) => setIdea(e.target.value)}
            placeholder="Describe the outcome you want, in your own words. This is what the worker is asked to do."
            required
          />
        </label>

        {references.length > 0 ? (
          <fieldset className="min-w-0 space-y-1">
            <legend className="mb-1 text-sm font-medium">Design references</legend>
            <div className="max-h-52 space-y-2 overflow-y-auto">
              {references.map((r) => (
                <label key={r.id} className="flex cursor-pointer items-start gap-3 text-sm">
                  <input type="checkbox" className="checkbox checkbox-sm mt-0.5 shrink-0" checked={pickedRefs.includes(r.id)} onChange={() => toggle(pickedRefs, setPickedRefs, r.id)} />
                  <span className="min-w-0">
                    <span className="block truncate">{r.title}</span>
                    <span className="block truncate text-xs opacity-60">{[KIND_LABEL[r.kind], ...r.tags].join(" \u00b7 ")}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : null}

        {skills.length > 0 ? (
          <fieldset className="space-y-1">
            <legend className="mb-1 text-sm font-medium">Skills to follow</legend>
            {skills.map((name) => (
              <label key={name} className="flex cursor-pointer items-center gap-3 text-sm">
                <input type="checkbox" className="checkbox checkbox-sm" checked={pickedSkills.includes(name)} onChange={() => toggle(pickedSkills, setPickedSkills, name)} />
                {name}
              </label>
            ))}
          </fieldset>
        ) : null}

        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            {error}
          </div>
        ) : null}

        <div className="modal-action mt-0">
          <button type="button" className="btn btn-sm" onClick={() => ref.current?.close()}>
            Cancel
          </button>
          <button type="submit" className="btn btn-sm btn-primary" disabled={busy || title.trim() === "" || idea.trim() === ""}>
            {busy ? <span className="loading loading-spinner loading-xs" /> : null}
            Create item
          </button>
        </div>
      </form>
      <form method="dialog" className="modal-backdrop">
        <button type="submit" aria-label="Close dialog">
          close
        </button>
      </form>
    </dialog>
  );
}
