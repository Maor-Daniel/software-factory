import type { ChatMeta, ItemSummary, Project } from "@factory/core";
import { useEffect, useState } from "react";
import { api } from "./api";
import { countNeedsYou } from "./pipeline-ui";
import { workspaceHref } from "./route";
import { errorMessage } from "./skills-ui";

interface ProjectsResponse {
  projects: Project[];
  checkouts: Record<string, string>;
}

/** The entry screen: every registered project is a workspace. */
export function Workspaces() {
  const [data, setData] = useState<ProjectsResponse | null>(null);
  const [items, setItems] = useState<ItemSummary[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<ProjectsResponse>("/api/projects").then(setData, (err) => setError(errorMessage(err)));
    api<{ items: ItemSummary[] }>("/api/items").then(
      (r) => setItems(r.items),
      () => undefined,
    );
  }, []);

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Workspaces</h1>
          <p className="text-sm opacity-70">One workspace per project. Chat, the pipeline and presentations for a project live together inside it.</p>
        </div>
        <a href="#/projects" className="btn btn-sm">
          Manage projects
        </a>
      </header>

      {error ? (
        <div role="alert" className="alert alert-error">
          {error}
        </div>
      ) : null}
      {data === null && !error ? <div className="py-10 text-center text-sm opacity-60">Loading...</div> : null}

      {data && data.projects.length === 0 ? (
        <div role="status" className="alert alert-info alert-soft items-start text-sm sm:items-center">
          <span className="min-w-0 flex-1">There are no workspaces yet. Add a project and it appears here.</span>
          <a href="#/projects" className="btn btn-sm btn-primary">
            Add a project
          </a>
        </div>
      ) : null}

      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {(data?.projects ?? []).map((p) => {
          const mine = items.filter((i) => i.project === p.name);
          const waiting = countNeedsYou(mine);
          const checkout = data?.checkouts[p.name];
          return (
            <li key={p.name}>
              <a href={workspaceHref(p.name)} className="card h-full border border-base-300 bg-base-100 shadow-sm transition hover:border-primary/60">
                <div className="card-body gap-2 p-4">
                  <h2 className="card-title break-all text-base">{p.name}</h2>
                  <p className="break-all text-xs opacity-60">{p.remote}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    <span className="badge badge-sm badge-ghost">
                      {mine.length} {mine.length === 1 ? "item" : "items"}
                    </span>
                    {waiting > 0 ? <span className="badge badge-sm badge-warning">{waiting} waiting for you</span> : null}
                    {checkout === undefined ? <span className="badge badge-sm badge-soft badge-error">No local checkout</span> : null}
                  </div>
                </div>
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** How many changes Claude is waiting on in this workspace's chats. Read often enough that the tab can ask for the person when they are elsewhere. */
function useChatNeedsYou(project: string): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let live = true;
    const check = () =>
      api<{ working: { kind: string; project: string | null; approvals: number }[] }>("/api/working").then(
        (r) => live && setCount(r.working.filter((w) => w.kind === "chat" && w.project === project).reduce((n, w) => n + w.approvals, 0)),
        () => undefined,
      );
    void check();
    const t = setInterval(check, 4000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [project]);
  return count;
}

/** Whether any presentation is being worked on. Asked once, and again every few seconds only while the answer is yes. */
function useWorkerActivity(): boolean {
  const [working, setWorking] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () =>
      api<{ working?: Record<string, unknown> }>("/api/presentations").then(
        (r) => {
          if (!live) return;
          const any = Object.keys(r.working ?? {}).length > 0;
          setWorking(any);
          if (any) timer = setTimeout(check, 5000);
        },
        () => undefined,
      );
    void check();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);
  return working;
}

const PAGES = [
  { page: "overview", label: "Overview" },
  { page: "chat", label: "Chat" },
  { page: "files", label: "Files" },
  { page: "pipeline", label: "Pipeline" },
  { page: "programs", label: "Programs" },
  { page: "features", label: "Features" },
  { page: "presentations", label: "Presentations" },
] as const;

/** The pages of one workspace, shown as tabs under its name so they work at any width. */
export function WorkspaceHeader({ project, current }: { project: string; current: (typeof PAGES)[number]["page"] }) {
  const working = useWorkerActivity();
  const needsYou = useChatNeedsYou(project);
  return (
    <div className="mb-5 space-y-2">
      <div className="flex items-center gap-2 text-sm">
        <a href="#/" className="link link-hover opacity-70">
          Workspaces
        </a>
        <span className="opacity-40" aria-hidden="true">
          /
        </span>
        <span className="break-all font-semibold">{project}</span>
      </div>
      <nav aria-label={`${project} workspace`} className="tabs tabs-border flex-nowrap overflow-x-auto">
        {PAGES.map((p) => (
          <a key={p.page} href={workspaceHref(project, p.page)} className={`tab ${p.page === current ? "tab-active" : ""}`} aria-current={p.page === current ? "page" : undefined}>
            {p.label}
            {p.page === "chat" && needsYou > 0 ? (
              <span className="badge badge-sm badge-warning ml-2" role="status" aria-label={`Claude is waiting for you on ${needsYou} ${needsYou === 1 ? "change" : "changes"}`}>
                Needs you
              </span>
            ) : null}
            {p.page === "presentations" && working ? <span className="status status-primary ml-2 animate-pulse" role="status" aria-label="A presentation is being worked on" /> : null}
          </a>
        ))}
      </nav>
    </div>
  );
}

/** The workspace home: what needs the person, and the latest chats. */
export function WorkspaceOverview({ project }: { project: string }) {
  const [items, setItems] = useState<ItemSummary[] | null>(null);
  const [chats, setChats] = useState<ChatMeta[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ items: ItemSummary[] }>(`/api/items?project=${encodeURIComponent(project)}`).then(
      (r) => setItems(r.items),
      (err) => setError(errorMessage(err)),
    );
    api<{ conversations: ChatMeta[] }>("/api/chat/conversations").then(
      (r) => setChats(r.conversations.filter((c) => c.project === project)),
      () => setChats([]),
    );
  }, [project]);

  const waiting = countNeedsYou(items ?? []);
  const active = (items ?? []).filter((i) => i.current !== null).length;
  return (
    <div className="space-y-5">
      {error ? (
        <div role="alert" className="alert alert-error">
          {error}
        </div>
      ) : null}
      <div className="stats stats-vertical w-full bg-base-100 shadow sm:stats-horizontal">
        <div className="stat">
          <div className="stat-title">Waiting for you</div>
          <div className="stat-value">{items === null ? "-" : waiting}</div>
          <div className="stat-desc">
            <a className="link" href={workspaceHref(project, "pipeline")}>
              Open the pipeline
            </a>
          </div>
        </div>
        <div className="stat">
          <div className="stat-title">In progress</div>
          <div className="stat-value">{items === null ? "-" : active}</div>
          <div className="stat-desc">work items</div>
        </div>
        <div className="stat">
          <div className="stat-title">Chats</div>
          <div className="stat-value">{chats === null ? "-" : chats.length}</div>
          <div className="stat-desc">
            <a className="link" href={workspaceHref(project, "chat")}>
              Start or continue one
            </a>
          </div>
        </div>
      </div>

      <section className="card bg-base-100 shadow">
        <div className="card-body gap-2">
          <h2 className="card-title text-base">Recent chats</h2>
          {chats !== null && chats.length === 0 ? <p className="text-sm opacity-60">No chats in this workspace yet.</p> : null}
          <ul className="divide-y divide-base-200">
            {(chats ?? []).slice(0, 5).map((c) => (
              <li key={c.id}>
                <a href={workspaceHref(project, "chat", c.id)} className="flex items-center justify-between gap-3 py-2 text-sm hover:text-primary">
                  <span className="min-w-0 truncate">{c.title}</span>
                  <span className="shrink-0 text-xs opacity-60">{new Date(c.updated_at).toLocaleDateString()}</span>
                </a>
              </li>
            ))}
          </ul>
        </div>
      </section>
    </div>
  );
}
