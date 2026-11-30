import type { FirstMateView, ItemSummary, MissionsSettings, PreflightCheck, Project } from "@factory/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, send } from "./api";
import { EnableRealWorkersDialog } from "./EnableRealWorkersDialog";
import { FirstMatePanel } from "./FirstMatePanel";
import { ItemDialog } from "./ItemDialog";
import { NewItemDialog } from "./NewItemDialog";
import { hashParam } from "./search-ui";
import { attentionCount, firstMateLabel } from "./first-mate-ui";
import { ProjectDialog } from "./ProjectDialog";
import { SetupMissionsDialog } from "./SetupMissionsDialog";
import { ATTENTION_STYLE, BOARD_STAGES, STAGE_TITLE, STATUS, attentionFirst, countNeedsYou, filterItemsByTitle, filterNeedsYou, lostCardLine, onItemEvents, safePrUrl } from "./pipeline-ui";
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
  const [query, setQuery] = useState("");
  const [onlyNeedsYou, setOnlyNeedsYou] = useState(false);
  const [missions, setMissions] = useState<MissionsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(() => hashParam("item") || null);
  const [creating, setCreating] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [addingProject, setAddingProject] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // The first mate, when there is a firstmate to run one. Null when it cannot be asked.
  const [firstMate, setFirstMate] = useState<FirstMateView | null>(null);
  const [firstMateOpen, setFirstMateOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const q = project ? `?project=${encodeURIComponent(project)}` : "";
      const [list, mission] = await Promise.all([api<{ items: ItemSummary[] }>(`/api/items${q}`), api<MissionsInfo>("/api/missions")]);
      setItems(list.items);
      setMissions(mission);
      setError(null);
      api<FirstMateView>("/api/first-mate").then(setFirstMate, () => setFirstMate(null));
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
  const shown = useMemo(() => attentionFirst(filterNeedsYou(filterItemsByTitle(items ?? [], query), onlyNeedsYou)), [items, query, onlyNeedsYou]);
  const active = shown.filter((i) => i.current !== null);
  const finished = shown.filter((i) => i.current === null);
  const noMatch = items !== null && query.trim() !== "" && shown.length === 0;

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Pipeline</h1>
          <p className="text-sm opacity-70">Work items move left to right. You approve the plan and the merge.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            className="input input-sm w-full sm:w-56"
            placeholder="Search items"
            aria-label="Search items by title"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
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
          {firstMate ? (
            <button type="button" className="btn btn-sm" onClick={() => setFirstMateOpen(true)}>
              {firstMateLabel(firstMate)}
              {attentionCount(firstMate) > 0 ? <span className="badge badge-sm badge-warning">{attentionCount(firstMate)}</span> : null}
            </button>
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

      {noMatch ? <div className="py-2 text-center text-sm opacity-60">No items match "{query.trim()}".</div> : null}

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
      {firstMateOpen ? <FirstMatePanel onClose={() => setFirstMateOpen(false)} onOpenItem={(id) => setOpenId(id)} onChanged={() => void load()} /> : null}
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
        <EnableRealWorkersDialog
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
  // A worker that is gone still has "Worker is building" as its stage's detail, which is not true any more.
  const detail = lostCardLine(attention) ?? s?.detail;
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
        {item.program ? <span className="badge badge-sm badge-ghost" title="Launched from a program">Program: {item.program.chunk}</span> : null}
      </div>
      {detail ? <div className="mt-2 line-clamp-2 text-xs opacity-70">{detail}</div> : null}
    </button>
  );
}
