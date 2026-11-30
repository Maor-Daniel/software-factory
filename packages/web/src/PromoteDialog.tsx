import type { DreamMeta, Inventory, Project, PromoteResult } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { errorMessage } from "./skills-ui";

interface Props {
  dream: DreamMeta;
  /** What a promotion would send, built from the brief. The person reads it and may change it. */
  draft: { title: string; idea: string };
  onClose(): void;
  onPromoted(result: PromoteResult): void;
}

/** Bringing an idea to the pipeline is the person's decision, and this is where they make it: which project, what text, and whether to plan now. */
export function PromoteDialog({ dream, draft, onClose, onPromoted }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [project, setProject] = useState("");
  const [title, setTitle] = useState(draft.title);
  const [idea, setIdea] = useState(draft.idea);
  const [skills, setSkills] = useState<string[]>([]);
  const [pickedSkills, setPickedSkills] = useState<string[]>([]);
  const [start, setStart] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);
  useEffect(() => {
    api<{ projects: Project[] }>("/api/projects").then(
      (r) => {
        setProjects(r.projects);
        setProject((p) => p || (r.projects.find((x) => x.delivery_mode !== "local-only")?.name ?? ""));
      },
      (err) => setError(errorMessage(err)),
    );
  }, []);

  // Skills the factory manages for the chosen project or globally, which the worker can be told to follow, as in a new item.
  useEffect(() => {
    api<Inventory>("/api/skills")
      .then((inv) => {
        const names = [...new Set(inv.rows.filter((r) => r.source === "factory" && r.valid && (r.scope.kind === "global" || r.scope.project === project)).map((r) => r.name))].sort();
        setSkills(names);
        setPickedSkills((picked) => picked.filter((n) => names.includes(n)));
      })
      .catch(() => undefined);
  }, [project]);

  // A local-only project has no pull request stages, which the pipeline cannot run yet, so it cannot receive an item.
  const usable = (projects ?? []).filter((p) => p.delivery_mode !== "local-only");
  const skipped = (projects ?? []).filter((p) => p.delivery_mode === "local-only");
  const assumed = Object.values(dream.coverage).filter((c) => c === "assumed").length;
  const ok = project !== "" && title.trim() !== "" && idea.trim() !== "";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      onPromoted(await send<PromoteResult>("POST", `/api/dreams/${encodeURIComponent(dream.id)}/promote`, { project, title: title.trim(), idea: idea.trim(), skills: pickedSkills, start }));
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="promote-title" onClose={onClose}>
      <form className="modal-box flex max-h-[90vh] w-11/12 max-w-2xl flex-col gap-4 overflow-y-auto" onSubmit={(e) => void submit(e)}>
        <div>
          <h2 id="promote-title" className="text-xl font-bold">
            Bring to the pipeline
          </h2>
          <p className="text-sm opacity-70">This creates a work item in a project, with the text below as the idea. Nothing is built until you say so in the pipeline.</p>
        </div>

        <label className="form-control w-full">
          <span className="mb-1 block text-sm font-medium">Project</span>
          <select className="select w-full" value={project} onChange={(e) => setProject(e.target.value)} disabled={projects === null || usable.length === 0} required>
            {usable.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
          </select>
          {projects !== null && usable.length === 0 ? <span className="mt-1 block text-xs text-warning">No project can take an item yet. Add one with a pull request delivery mode first.</span> : null}
          {skipped.length > 0 ? <span className="mt-1 block text-xs opacity-60">Not listed: {skipped.map((p) => p.name).join(", ")}. A project in local-only mode has no pull request stages, which the pipeline does not support yet.</span> : null}
        </label>

        <label className="form-control w-full">
          <span className="mb-1 block text-sm font-medium">Title</span>
          <input className="input w-full" dir="auto" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} required />
        </label>

        <label className="form-control w-full">
          <span className="mb-1 block text-sm font-medium">The idea, as the worker will read it</span>
          <textarea className="textarea h-64 w-full text-sm" dir="auto" value={idea} maxLength={20000} onChange={(e) => setIdea(e.target.value)} required />
          <span className="mt-1 block text-xs opacity-60">
            {assumed > 0 ? `${assumed} ${assumed === 1 ? "topic is" : "topics are"} listed under "Assumed, not confirmed", so the worker does not read a guess as a fact. ` : ""}
            Edit anything that is wrong. What you see here is exactly what is sent.
          </span>
        </label>

        {skills.length > 0 ? (
          <fieldset className="space-y-1">
            <legend className="mb-1 text-sm font-medium">Skills to follow</legend>
            {skills.map((name) => (
              <label key={name} className="flex cursor-pointer items-center gap-3 text-sm">
                <input
                  type="checkbox"
                  className="checkbox checkbox-sm"
                  checked={pickedSkills.includes(name)}
                  onChange={() => setPickedSkills((p) => (p.includes(name) ? p.filter((n) => n !== name) : [...p, name]))}
                />
                {name}
              </label>
            ))}
          </fieldset>
        ) : null}

        <label className="flex cursor-pointer items-start gap-3 text-sm">
          <input type="checkbox" className="checkbox checkbox-sm mt-0.5" checked={start} onChange={(e) => setStart(e.target.checked)} />
          <span>
            Start planning now
            <span className="block text-xs opacity-60">A scout reads the project and writes a plan for you to approve. Leave it off to start from the pipeline later.</span>
          </span>
        </label>

        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            {error}
          </div>
        ) : null}

        <div className="modal-action mt-0">
          <button type="button" className="btn btn-sm" onClick={() => ref.current?.close()}>
            Cancel
          </button>
          <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !ok}>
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
