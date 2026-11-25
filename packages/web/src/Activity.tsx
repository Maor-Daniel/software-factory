import type { ActivityOverview, ProjectActivity } from "@factory/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, send } from "./api";
import { CI_STATE, FILTERS, type Filter, SOURCE_LABEL, TONE_DOT, clock, filterEvents, groupByDay, onActivityEvents, repoUrl, safeGithubUrl, timeAgo } from "./activity-ui";
import { errorMessage } from "./skills-ui";

export function Activity() {
  const [data, setData] = useState<ActivityOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [project, setProject] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api<ActivityOverview>("/api/activity?limit=500"));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The server says when GitHub was read or an item moved. A short delay folds a burst of events into one read.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onActivityEvents(() => {
      clearTimeout(timer);
      timer = setTimeout(() => void load(), 300);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [load]);

  async function refresh() {
    setRefreshing(true);
    try {
      await send("POST", "/api/activity/refresh", project ? { project } : {});
      await load();
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setRefreshing(false);
    }
  }

  const projects = data?.projects ?? [];
  const shown = useMemo(() => filterEvents((data?.events ?? []).filter((e) => project === "" || e.project === project), filter), [data, project, filter]);
  const groups = useMemo(() => groupByDay(shown), [shown]);
  const cards = projects.filter((p) => project === "" || p.name === project);

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Activity</h1>
          <p className="text-sm opacity-70">What GitHub Actions ran and what the factory did, in one timeline per repository.</p>
        </div>
        <button type="button" className="btn btn-sm" disabled={refreshing} onClick={() => void refresh()}>
          {refreshing ? <span className="loading loading-spinner loading-xs" /> : null}
          Refresh from GitHub
        </button>
      </header>

      {loadError ? (
        <div role="alert" className="alert alert-error">
          {loadError}
        </div>
      ) : null}

      {data ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <select className="select select-sm w-full sm:w-56" aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
              <option value="">All projects</option>
              {projects.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
            <div className="join" role="group" aria-label="Show">
              {FILTERS.map((f) => {
                const count = filterEvents((data.events ?? []).filter((e) => project === "" || e.project === project), f.id).length;
                return (
                  <button key={f.id} type="button" aria-pressed={filter === f.id} className={`btn btn-sm join-item ${filter === f.id ? "btn-primary" : ""}`} onClick={() => setFilter(f.id)}>
                    {f.label}
                    <span className="badge badge-sm badge-ghost ml-1">{count}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {projects.length === 0 ? <p className="rounded-box bg-base-100 p-4 text-sm opacity-70 shadow">No projects yet. Add one with `factory project add`.</p> : null}
          <div className="space-y-3">
            {cards.map((p) => (
              <RepoCard key={p.name} p={p} />
            ))}
          </div>

          <section aria-label="Timeline" className="rounded-box bg-base-100 p-4 shadow">
            {groups.length === 0 ? <p className="py-6 text-center text-sm opacity-60">Nothing yet. Runs appear once GitHub has been read, and the factory&apos;s events appear as items move.</p> : null}
            {groups.map((g) => (
              <div key={g.day} className="mb-4 last:mb-0">
                <h2 className="mb-1 text-xs font-semibold uppercase tracking-wide opacity-60">{g.day}</h2>
                <ul className="divide-y divide-base-200">
                  {g.events.map((e) => {
                    const link = safeGithubUrl(e.url);
                    return (
                      <li key={e.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2">
                        <span className="w-[4.5rem] shrink-0 whitespace-nowrap pt-0.5 text-xs tabular-nums opacity-60">{clock(e.ts)}</span>
                        <span className={`status ${TONE_DOT[e.tone]} mt-1.5 shrink-0`} role="img" aria-label={e.tone} />
                        <div className="min-w-0 flex-1">
                          <div className="break-words text-sm font-medium">{e.title}</div>
                          {e.detail ? <div className="break-words text-xs opacity-70">{e.detail}</div> : null}
                          <div className="text-xs opacity-50">
                            {SOURCE_LABEL[e.source]}
                            {project === "" ? ` · ${e.project}` : ""}
                            {e.item_title ? ` · ${e.item_title}` : ""}
                          </div>
                        </div>
                        {link ? (
                          <a className="link link-primary text-xs" href={link} target="_blank" rel="noopener noreferrer">
                            {e.source === "ci" ? "View run" : "View PR"}
                          </a>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </section>
        </>
      ) : loadError ? null : (
        <div className="py-10 text-center text-sm opacity-60">Loading...</div>
      )}
    </div>
  );
}

function RepoCard({ p }: { p: ProjectActivity }) {
  const ui = CI_STATE[p.ci.state];
  const link = repoUrl(p.repo);
  const read = timeAgo(p.ci.fetched_at);
  const until = p.ci.backoff_until ? new Date(p.ci.backoff_until).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : null;
  return (
    <div className="space-y-2 rounded-box bg-base-100 p-4 shadow">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="font-semibold">{p.name}</h2>
        {link ? (
          <a className="link link-hover text-sm" href={link} target="_blank" rel="noopener noreferrer">
            {p.repo}
          </a>
        ) : null}
        <span className={`badge badge-sm ${ui.cls}`}>{ui.text}</span>
        {p.ci.refreshing ? <span className="loading loading-spinner loading-xs" aria-label="Reading GitHub" /> : null}
        {read ? <span className="text-xs opacity-60">read {read}</span> : null}
      </div>
      {p.ci.state === "no-github" ? <p className="text-xs opacity-70">This project&apos;s remote is not on github.com, so there are no workflow runs to show.</p> : null}
      {p.ci.message && p.ci.state !== "no-github" && p.ci.state !== "rate-limited" ? <p className="break-words text-xs opacity-80">{p.ci.message}</p> : null}
      {ui.hint ? <p className="text-xs opacity-70">{ui.hint}{until && p.ci.state === "rate-limited" ? ` Waiting until ${until}.` : ""}</p> : null}
      {p.ci.latest.length > 0 ? (
        <ul className="flex flex-wrap gap-2" aria-label="Latest run of each workflow">
          {p.ci.latest.map((r) => {
            const done = r.status === "completed";
            const cls = !done ? "badge-soft badge-info" : r.conclusion === "success" ? "badge-soft badge-success" : r.conclusion === "failure" || r.conclusion === "timed_out" ? "badge-soft badge-error" : "badge-ghost";
            const url = safeGithubUrl(r.url);
            const text = `${r.workflow || "Workflow"}: ${done ? (r.conclusion ?? "finished").replace(/_/g, " ") : r.status.replace(/_/g, " ")}${r.branch ? ` on ${r.branch}` : ""}`;
            return (
              <li key={r.workflow}>
                {url ? (
                  <a className={`badge ${cls} max-w-full truncate`} href={url} target="_blank" rel="noopener noreferrer" title={timeAgo(r.at) ?? undefined}>
                    {text}
                  </a>
                ) : (
                  <span className={`badge ${cls}`}>{text}</span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
