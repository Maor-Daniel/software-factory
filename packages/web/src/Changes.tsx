import type { ChangeDetail, ChangePull, ChangesOverview, ProjectChanges, PullFile, PullFilter } from "@factory/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CI_STATE, clock, repoUrl, safeGithubUrl, timeAgo } from "./activity-ui";
import { api, send } from "./api";
import { INTENT_BADGE, LINE_CLASS, PULL_FILTERS, STATE_BADGE, fileStatus, firstLine, groupPullsByDay, happenedAt, onChangesEvents, patchLines, plural } from "./changes-ui";
import { errorMessage } from "./skills-ui";

const keyOf = (p: Pick<ChangePull, "project" | "number">) => `${p.project}#${p.number}`;

export function Changes() {
  const [data, setData] = useState<ChangesOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [project, setProject] = useState("");
  const [filter, setFilter] = useState<PullFilter>("active");
  const [open, setOpen] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // Bumped when the list is read again, so an open pull request reads its files again too.
  const [tick, setTick] = useState(0);

  const load = useCallback(async () => {
    try {
      setData(await api<ChangesOverview>(`/api/changes?state=${filter}&limit=200`));
      setLoadError(null);
      setTick((t) => t + 1);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, [filter]);

  useEffect(() => {
    void load();
  }, [load]);

  // The server says when GitHub was read or an item moved. A short delay folds a burst of events into one read.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onChangesEvents(() => {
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
      await send("POST", "/api/changes/refresh", project ? { project } : {});
      await load();
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setRefreshing(false);
    }
  }

  const projects = data?.projects ?? [];
  const shown = useMemo(() => (data?.pulls ?? []).filter((p) => project === "" || p.project === project), [data, project]);
  const groups = useMemo(() => groupPullsByDay(shown), [shown]);
  const cards = projects.filter((p) => project === "" || p.name === project);

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Changes</h1>
          <p className="text-sm opacity-70">What each pull request changed in your code, and what it was for.</p>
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
            <div className="join flex-wrap" role="group" aria-label="Show">
              {PULL_FILTERS.map((f) => (
                <button key={f.id} type="button" aria-pressed={filter === f.id} className={`btn btn-sm join-item ${filter === f.id ? "btn-primary" : ""}`} onClick={() => setFilter(f.id)}>
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {projects.length === 0 ? <p className="rounded-box bg-base-100 p-4 text-sm opacity-70 shadow">No projects yet. Add one with `factory project add`.</p> : null}
          <div className="space-y-3">
            {cards.map((p) => (
              <RepoCard key={p.name} p={p} />
            ))}
          </div>

          <section aria-label="Pull requests" className="rounded-box bg-base-100 p-4 shadow">
            {groups.length === 0 ? <p className="py-6 text-center text-sm opacity-60">Nothing to show. Pull requests appear once GitHub has been read.</p> : null}
            {groups.map((g) => (
              <div key={g.day} className="mb-4 last:mb-0">
                <h2 className="mb-1 text-xs font-semibold uppercase tracking-wide opacity-60">{g.day}</h2>
                <ul className="divide-y divide-base-200">
                  {g.pulls.map((p) => (
                    <PullRow key={keyOf(p)} pull={p} showProject={project === ""} expanded={open === keyOf(p)} onToggle={() => setOpen(open === keyOf(p) ? null : keyOf(p))} tick={tick} />
                  ))}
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

function RepoCard({ p }: { p: ProjectChanges }) {
  const ui = CI_STATE[p.pulls.state];
  const link = repoUrl(p.repo);
  const read = timeAgo(p.pulls.fetched_at);
  const until = p.pulls.backoff_until ? new Date(p.pulls.backoff_until).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : null;
  return (
    <div className="space-y-1 rounded-box bg-base-100 p-4 shadow">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="font-semibold">{p.name}</h2>
        {link ? (
          <a className="link link-hover text-sm" href={link} target="_blank" rel="noopener noreferrer">
            {p.repo}
          </a>
        ) : null}
        <span className={`badge badge-sm ${ui.cls}`}>{ui.text}</span>
        {p.pulls.refreshing ? <span className="loading loading-spinner loading-xs" aria-label="Reading GitHub" /> : null}
        {read ? <span className="text-xs opacity-60">read {read}</span> : null}
      </div>
      {p.pulls.state === "no-github" ? <p className="text-xs opacity-70">This project&apos;s remote is not on github.com, so there are no pull requests to show.</p> : null}
      {p.pulls.message && p.pulls.state !== "no-github" && p.pulls.state !== "rate-limited" ? <p className="break-words text-xs opacity-80">{p.pulls.message}</p> : null}
      {ui.hint ? (
        <p className="text-xs opacity-70">
          {ui.hint}
          {until && p.pulls.state === "rate-limited" ? ` Waiting until ${until}.` : ""}
        </p>
      ) : null}
    </div>
  );
}

function PullRow({ pull, showProject, expanded, onToggle, tick }: { pull: ChangePull; showProject: boolean; expanded: boolean; onToggle: () => void; tick: number }) {
  const state = STATE_BADGE[pull.state];
  const intent = INTENT_BADGE[pull.intent.source];
  const link = safeGithubUrl(pull.url);
  const why = firstLine(pull.intent.text);
  const panel = `pull-${keyOf(pull).replace(/[^\w-]/g, "-")}`;
  return (
    <li className="py-2">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <span className="w-[4.5rem] shrink-0 whitespace-nowrap pt-0.5 text-xs tabular-nums opacity-60">{clock(happenedAt(pull))}</span>
        <button type="button" className="min-w-0 flex-1 text-left" aria-expanded={expanded} aria-controls={panel} onClick={onToggle}>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="break-words text-sm font-medium">{pull.title || `Pull request #${pull.number}`}</span>
            <span className="text-xs opacity-60">#{pull.number}</span>
            <span className={`badge badge-sm ${state.cls}`}>{pull.draft && pull.state === "open" ? "Draft" : state.text}</span>
            <span className="text-xs tabular-nums">
              <span className="text-success">+{pull.additions}</span> <span className="text-error">-{pull.deletions}</span>
            </span>
            <span className="text-xs opacity-60">{plural(pull.changed_files, "file")}</span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className={`badge badge-xs ${intent.cls}`} title={intent.hint}>
              {intent.text}
            </span>
            {why ? <span className="min-w-0 break-words opacity-70">{why}</span> : null}
          </div>
          <div className="text-xs opacity-50">
            {pull.author ?? "unknown author"}
            {showProject ? ` · ${pull.project}` : ""}
            {pull.branch ? ` · ${pull.branch}` : ""}
          </div>
        </button>
        {link ? (
          <a className="link link-primary text-xs" href={link} target="_blank" rel="noopener noreferrer">
            View PR
          </a>
        ) : null}
      </div>
      {expanded ? <Detail id={panel} pull={pull} tick={tick} /> : null}
    </li>
  );
}

function Detail({ id, pull, tick }: { id: string; pull: ChangePull; tick: number }) {
  const [detail, setDetail] = useState<ChangeDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api<ChangeDetail>(`/api/changes/${encodeURIComponent(pull.project)}/${pull.number}`, controller.signal)
      .then((d) => {
        setDetail(d);
        setError(null);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(errorMessage(err));
      });
    return () => controller.abort();
    // `tick` makes it read again when the list did.
  }, [pull.project, pull.number, tick]);

  const shown = detail?.pull ?? pull;
  const intent = shown.intent;
  const badge = INTENT_BADGE[intent.source];
  const body = shown.body.trim();
  return (
    <div id={id} className="mt-3 space-y-4 rounded-box bg-base-200/50 p-3 sm:ml-[5.25rem]">
      <section aria-label="Why it was made" className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold">Why</h3>
          <span className={`badge badge-sm ${badge.cls}`}>{badge.text}</span>
          <span className="text-xs opacity-60">{badge.hint}</span>
        </div>
        {intent.text ? (
          <>
            {intent.title ? <div className="break-words text-sm font-medium">{intent.title}</div> : null}
            <p className="whitespace-pre-wrap break-words text-sm">{intent.text}</p>
          </>
        ) : (
          <p className="text-sm opacity-70">Nothing was written about why. Read the files below to see what it did.</p>
        )}
        {intent.plan_excerpt ? (
          <details>
            <summary className="cursor-pointer text-xs font-semibold">Approved plan</summary>
            <pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded bg-base-100 p-2 text-xs">{intent.plan_excerpt}</pre>
          </details>
        ) : null}
        {intent.source === "factory-item" && body ? (
          <details>
            <summary className="cursor-pointer text-xs font-semibold">Description on GitHub</summary>
            <p className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded bg-base-100 p-2 text-xs">{body}</p>
          </details>
        ) : null}
      </section>

      <section aria-label="What changed" className="space-y-2">
        <h3 className="text-sm font-semibold">
          What changed
          {detail ? <span className="ml-2 text-xs font-normal opacity-60">{plural(detail.files.length, "file")}</span> : null}
        </h3>
        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            {error}
          </div>
        ) : null}
        {!detail && !error ? (
          <div className="flex items-center gap-2 text-sm opacity-60">
            <span className="loading loading-spinner loading-xs" /> Reading the files...
          </div>
        ) : null}
        {detail?.files_error ? (
          <div role="alert" className="alert alert-warning text-sm">
            {detail.files_error}
          </div>
        ) : null}
        {detail?.truncated ? <p className="text-xs opacity-70">This pull request is larger than the factory reads. Some files or diffs are left out. View it on GitHub for the rest.</p> : null}
        {detail && detail.files.length === 0 && !detail.files_error ? <p className="text-sm opacity-70">No files were changed.</p> : null}
        <ul className="space-y-2">
          {detail?.files.map((f) => (
            <FileDiff key={f.filename} file={f} link={safeGithubUrl(pull.url)} />
          ))}
        </ul>
      </section>
    </div>
  );
}

function FileDiff({ file, link }: { file: PullFile; link: string | null }) {
  const diff = useMemo(() => (file.patch ? patchLines(file.patch) : null), [file.patch]);
  const gh = link ? (
    <a className="link link-primary" href={link} target="_blank" rel="noopener noreferrer">
      View it on GitHub
    </a>
  ) : null;
  return (
    <li className="rounded border border-base-300 bg-base-100">
      <details>
        <summary className="flex cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1.5 text-sm">
          <span className="min-w-0 break-all font-mono text-xs">
            {file.previous_filename ? `${file.previous_filename} → ` : ""}
            {file.filename}
          </span>
          <span className="badge badge-ghost badge-xs">{fileStatus(file.status)}</span>
          <span className="text-xs tabular-nums">
            <span className="text-success">+{file.additions}</span> <span className="text-error">-{file.deletions}</span>
          </span>
        </summary>
        {diff ? (
          <div className="overflow-x-auto border-t border-base-300">
            <pre className="min-w-max text-xs leading-5">
              {diff.lines.map((l, i) => (
                <div key={i} className={`px-2 ${LINE_CLASS[l.kind]}`}>
                  {l.text === "" ? " " : l.text}
                </div>
              ))}
            </pre>
            {diff.hidden > 0 || file.patch_cut ? (
              <p className="border-t border-base-300 px-2 py-1 text-xs opacity-70">
                {diff.hidden > 0 ? `${plural(diff.hidden, "more line")} not shown. ` : ""}
                {file.patch_cut ? "This diff was cut because it is long. " : ""}
                {gh}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="border-t border-base-300 px-2 py-1.5 text-xs opacity-70">No diff to show here, because the file is binary or too large. {gh}</p>
        )}
      </details>
    </li>
  );
}
