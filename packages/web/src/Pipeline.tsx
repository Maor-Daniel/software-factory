import type { ItemSummary, MissionsSettings, PreflightCheck, Project } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { ItemDialog } from "./ItemDialog";
import { NewItemDialog } from "./NewItemDialog";
import { ProjectDialog } from "./ProjectDialog";
import { SetupMissionsDialog } from "./SetupMissionsDialog";
import { ATTENTION_STYLE, BOARD_STAGES, STAGE_TITLE, STATUS, attentionFirst, countNeedsYou, filterNeedsYou, onItemEvents, safePrUrl } from "./pipeline-ui";
import { itemFromHash } from "./route";
import { errorMessage } from "./skills-ui";

interface MissionsInfo {
  checks: PreflightCheck[];
  settings: MissionsSettings;
  /** What setting missions up would download. */
  firstmate?: { repo: string; commit: string; root: string };
}

/** With a workspace the board shows only that project's items and creates new ones in it. Without, it is the factory-wide board. */
export function Pipeline({ workspace }: { workspace?: string } = {}) {
  const [items, setItems] = useState<ItemSummary[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [chosenProject, setProject] = useState("");
  const project = workspace ?? chosenProject;
  const [missions, setMissions] = useState<MissionsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(() => itemFromHash(window.location.hash));
  const [creating, setCreating] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [addingProject, setAddingProject] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [onlyNeedsYou, setOnlyNeedsYou] = useState(false);

  const load = useCallback(async () => {
    try {
      const q = project ? `?project=${encodeURIComponent(project)}` : "";
      const [list, mission] = await Promise.all([api<{ items: ItemSummary[] }>(`/api/items${q}`), api<MissionsInfo>("/api/missions")]);
      setItems(list.items);
      setMissions(mission);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [project]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadProjects = useCallback(() => {
    api<{ projects: Project[] }>("/api/projects")
      .then((r) => setProjects(r.projects))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    loadProjects();
  }, [loadProjects]);

  // Refresh when the server says something moved. Several events in a row collapse into one reload.
  const reload = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const stop = onItemEvents(() => {
      if (reload.current) clearTimeout(reload.current);
      reload.current = setTimeout(() => void load(), 250);
    });
    return () => {
      stop();
      if (reload.current) clearTimeout(reload.current);
    };
  }, [load]);

  const blocking = missions?.checks.filter((c) => c.required && !c.ok && c.id !== "real-workers") ?? [];
  const needsConsent = missions?.checks.find((c) => c.id === "real-workers" && !c.ok);
  const needsYouCount = countNeedsYou(items ?? []);
  // Items only change on a load, so this order only moves when the board reloads, never under the pointer.
  const shown = attentionFirst(filterNeedsYou(items ?? [], onlyNeedsYou));
  const active = shown.filter((i) => i.current !== null);
  const finished = shown.filter((i) => i.current === null);

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Pipeline</h1>
          <p className="text-sm opacity-70">Work items move left to right. You approve the plan and the merge.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={`btn btn-sm ${onlyNeedsYou ? "btn-warning" : "btn-outline"}`}
            aria-pressed={onlyNeedsYou}
            onClick={() => setOnlyNeedsYou((v) => !v)}
          >
            Needs you
            <span className="badge badge-sm badge-neutral">{needsYouCount}</span>
          </button>
          {workspace === undefined ? (
            <select className="select select-sm" aria-label="Filter by project" value={project} onChange={(e) => setProject(e.target.value)}>
              <option value="">All projects</option>
              {projects.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : null}
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={projects.length === 0}
            title={projects.length === 0 ? "Add a project first. Work items are built in a project." : undefined}
            onClick={() => setCreating(true)}
          >
            New item
          </button>
        </div>
      </header>

      {error ? (
        <div role="alert" className="alert alert-error">
          {error}
        </div>
      ) : null}

      {blocking.length > 0 ? (
        <div role="alert" className="alert alert-warning alert-vertical items-start text-left text-sm">
          <div className="font-semibold">Missions cannot start yet</div>
          <ul className="list-disc space-y-1 pl-5">
            {blocking.map((c) => (
              <li key={c.id}>{c.detail}</li>
            ))}
          </ul>
          {blocking.some((c) => c.id === "firstmate") && missions?.firstmate ? (
            <button type="button" className="btn btn-sm" onClick={() => setSettingUp(true)}>
              Set up firstmate
            </button>
          ) : null}
        </div>
      ) : null}

      {notice ? (
        <div role="status" className="alert alert-success alert-soft text-sm">
          {notice}
        </div>
      ) : null}

      {needsConsent ? (
        <div role="alert" className="alert alert-info alert-soft items-start text-sm sm:items-center">
          <span className="min-w-0 flex-1">Real workers are off. They start coding agents that run unattended, so the factory needs your OK first.</span>
          <button type="button" className="btn btn-sm" onClick={() => setEnabling(true)}>
            Review and enable
          </button>
        </div>
      ) : null}

      {projects.length === 0 && items !== null ? (
        <div role="status" className="alert alert-info alert-soft items-start text-sm sm:items-center">
          <span className="min-w-0 flex-1">There are no projects yet. Work items are built in a project, so add one first. The stages below are where items will move.</span>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setAddingProject(true)}>
            Add project
          </button>
        </div>
      ) : null}

      {items !== null ? (
        <div>
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(14rem,1fr))]">
            {BOARD_STAGES.map((stage) => {
              const here = active.filter((i) => i.current === stage);
              return (
                <section key={stage} className="min-w-0" aria-label={STAGE_TITLE[stage]}>
                  <h2 className="mb-2 flex items-center gap-2 px-1 text-sm font-semibold">
                    {STAGE_TITLE[stage]}
                    <span className="badge badge-sm badge-ghost">{here.length}</span>
                  </h2>
                  <div className="space-y-2 rounded-box bg-base-100/60 p-2 sm:min-h-24">
                    {here.length === 0 ? <div className="px-1 py-2 text-center text-xs opacity-40 sm:py-6">Nothing here</div> : null}
                    {here.map((item) => (
                      <ItemCard key={item.id} item={item} onOpen={() => setOpenId(item.id)} />
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        </div>
      ) : null}

      {finished.length > 0 ? (
        <section aria-label="Finished">
          <h2 className="mb-2 px-1 text-sm font-semibold">
            Finished <span className="badge badge-sm badge-ghost ml-1">{finished.length}</span>
          </h2>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {finished.map((item) => (
              <ItemCard key={item.id} item={item} onOpen={() => setOpenId(item.id)} />
            ))}
          </div>
        </section>
      ) : null}

      {items === null && !error ? <div className="py-10 text-center text-sm opacity-60">Loading...</div> : null}

      {creating ? (
        <NewItemDialog
          projects={projects}
          defaultProject={project}
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            void load();
            setOpenId(id);
          }}
        />
      ) : null}
      {openId ? <ItemDialog key={openId} id={openId} onClose={() => (setOpenId(null), window.history.replaceState(null, "", window.location.hash.split("?")[0]))} onChanged={() => void load()} /> : null}
      {addingProject ? (
        <ProjectDialog
          onClose={() => setAddingProject(false)}
          onAdded={(added) => {
            setNotice(`Added ${added.name}. Create the first item for it with New item.`);
            loadProjects();
          }}
        />
      ) : null}
      {settingUp && missions?.firstmate ? (
        <SetupMissionsDialog
          firstmate={missions.firstmate}
          onClose={() => setSettingUp(false)}
          onDone={(res) => {
            setNotice(res.installed ? `firstmate is installed at commit ${res.commit} in ${res.root}. It is third-party code, so you can read it there before you start a mission.` : `firstmate was already installed at commit ${res.commit} in ${res.root}.`);
            void load();
          }}
        />
      ) : null}
      {enabling ? (
        <EnableDialog
          onClose={() => setEnabling(false)}
          onEnabled={() => {
            setEnabling(false);
            void load();
          }}
        />
      ) : null}
    </div>
  );
}

function ItemCard({ item, onOpen }: { item: ItemSummary; onOpen(): void }) {
  const stage = item.current;
  const s = stage ? item.stages[stage] : null;
  const pr = safePrUrl(item.pr);
  const attention = item.attention;
  const style = attention ? ATTENTION_STYLE[attention.level] : null;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={attention ? `${attention.label}: ${item.title}` : undefined}
      className={`block w-full rounded-box border border-base-300 bg-base-100 p-3 text-left shadow-sm transition hover:border-primary/60 ${style?.edge ?? ""}`}
    >
      <div className="line-clamp-2 text-sm font-semibold">{item.title}</div>
      <div className="mt-1 text-xs opacity-60">{item.project}</div>
      <div className="mt-2 flex flex-wrap items-center gap-1">
        {attention && style ? (
          <span className={`badge badge-sm font-semibold ${style.badge}`}>
            <span aria-hidden="true">{style.icon}</span>
            {attention.label}
          </span>
        ) : s ? (
          <span className={`badge badge-sm ${STATUS[s.status].cls}`}>{STATUS[s.status].text}</span>
        ) : (
          <span className="badge badge-sm badge-soft badge-success">Merged</span>
        )}
        {item.stopped && attention?.kind !== "reopen" ? <span className="badge badge-sm badge-soft badge-error">Stopped</span> : null}
        {pr ? <span className="badge badge-sm badge-ghost">PR</span> : null}
      </div>
      {s?.detail ? <div className="mt-2 line-clamp-2 text-xs opacity-70">{s.detail}</div> : null}
    </button>
  );
}

function EnableDialog({ onClose, onEnabled }: { onClose(): void; onEnabled(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [understood, setUnderstood] = useState(false);
  const [mode, setMode] = useState<"auto" | "skip-permissions">("auto");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  async function enable() {
    setBusy(true);
    setError(null);
    try {
      await send("POST", "/api/missions/confirm", { acknowledge: true, permission_mode: mode });
      onEnabled();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="enable-title" onClose={onClose}>
      <div className="modal-box max-w-xl space-y-4">
        <h2 id="enable-title" className="text-xl font-bold">
          Enable real workers
        </h2>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          <li>A worker is a coding agent (for example Claude Code) that firstmate starts and leaves running unattended.</li>
          <li>
            Starting one edits trust entries in <code>~/.claude.json</code> so the agent can work in its own worktree without a prompt.
          </li>
          <li>The agent can change files and run commands in that worktree. It works in a clone, not in your own checkout.</li>
        </ul>
        <fieldset className="space-y-2">
          <legend className="text-sm font-semibold">Permission prompts</legend>
          <label className="flex cursor-pointer items-start gap-3 rounded-box border border-base-300 p-3">
            <input type="radio" name="mode" className="radio radio-primary mt-1" checked={mode === "auto"} onChange={() => setMode("auto")} />
            <span className="text-sm">
              <span className="font-semibold">Keep Claude Code&apos;s permission prompts</span>
              <span className="badge badge-primary badge-sm ml-2">recommended</span>
              <span className="block opacity-70">Workers use Claude Code&apos;s auto permission mode.</span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-3 rounded-box border border-base-300 p-3">
            <input type="radio" name="mode" className="radio radio-primary mt-1" checked={mode === "skip-permissions"} onChange={() => setMode("skip-permissions")} />
            <span className="text-sm">
              <span className="font-semibold">Skip permission prompts</span>
              <span className="block opacity-70">Launches workers with --dangerously-skip-permissions. They will not stop to ask.</span>
            </span>
          </label>
        </fieldset>
        <label className="flex cursor-pointer items-center gap-3 text-sm">
          <input type="checkbox" className="checkbox checkbox-sm" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />I understand and want to enable real workers
        </label>
        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            {error}
          </div>
        ) : null}
        <div className="modal-action">
          <form method="dialog">
            <button type="submit" className="btn btn-sm">
              Cancel
            </button>
          </form>
          <button type="button" className="btn btn-sm btn-primary" disabled={!understood || busy} onClick={() => void enable()}>
            {busy ? <span className="loading loading-spinner loading-xs" /> : null}
            Enable real workers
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
