import type { ExportPreview, SearchSettings, SearchSource, ToolRow } from "@factory/core";
import { useCallback, useEffect, useState } from "react";
import { ApiError, api, fetchBlob, send } from "./api";
import { ALL_SOURCES, SOURCE_LABEL } from "./search-ui";
import { RedeployCard } from "./RedeployCard";
import { LEFT_OUT_REASON, TOOL_LABEL, TOOL_STATE, canPin, exportFileName, parsePort, partLabel, saveBlob, sortParts } from "./settings-ui";
import { errorMessage, formatBytes } from "./skills-ui";

interface SettingsView {
  port: number;
  missions: { harness: string; real_workers_confirmed: boolean; permission_mode: "auto" | "skip-permissions" };
  search: SearchSettings;
  home: string;
  version: string;
}

interface Toast {
  kind: "success" | "error";
  text: string;
}

const CARD = "space-y-4 rounded-box bg-base-100 p-4 shadow sm:p-5";

export function Settings() {
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const [tools, setTools] = useState<ToolRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);

  const load = useCallback(async () => {
    const [s, p, t] = await Promise.allSettled([api<SettingsView>("/api/settings"), api<ExportPreview>("/api/export/preview"), api<{ rows: ToolRow[] }>("/api/tools")]);
    if (s.status === "fulfilled") setSettings(s.value);
    if (p.status === "fulfilled") setPreview(p.value);
    if (t.status === "fulfilled") setTools(t.value.rows);
    const failed = [s, p, t].find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    setLoadError(failed ? errorMessage(failed.reason) : null);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  const say = (kind: Toast["kind"], text: string) => setToast({ kind, text });

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-bold">Export &amp; settings</h1>
        <p className="text-sm opacity-70">Move this factory to another machine, keep track of the tools it was checked against, and change what it runs with.</p>
      </header>

      {loadError ? (
        <div role="alert" className="alert alert-error">
          {loadError}
        </div>
      ) : null}

      <RedeployCard onError={(t) => say("error", t)} />
      <ExportCard preview={preview} onError={(t) => say("error", t)} onDone={(t) => say("success", t)} />
      <ToolsCard rows={tools} onChanged={(rows) => setTools(rows)} onError={(t) => say("error", t)} onDone={(t) => say("success", t)} />
      {settings ? <SettingsCard settings={settings} onChanged={(s) => setSettings(s)} onError={(t) => say("error", t)} onDone={(t) => say("success", t)} /> : null}

      {settings ? <SearchCard settings={settings} onChanged={(s) => setSettings(s)} onError={(t) => say("error", t)} onDone={(t) => say("success", t)} /> : null}

      {toast ? (
        <div className="toast toast-end z-50">
          <div role="status" className={`alert ${toast.kind === "success" ? "alert-success" : "alert-error"}`}>
            <span className="min-w-0 break-words">{toast.text}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ExportCard({ preview, onError, onDone }: { preview: ExportPreview | null; onError(t: string): void; onDone(t: string): void }) {
  const [busy, setBusy] = useState(false);
  const blocked = (preview?.findings.length ?? 0) > 0;

  async function download() {
    setBusy(true);
    try {
      const blob = await fetchBlob("/api/export/bundle");
      const name = exportFileName();
      saveBlob(blob, name);
      onDone(`Exported ${name} (${formatBytes(blob.size)})`);
    } catch (err) {
      onError(err instanceof ApiError && err.code === "export-blocked" ? "The secret scan stopped the export. Remove what it lists and try again" : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={CARD} aria-labelledby="export-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="export-title" className="text-lg font-semibold">
            Export
          </h2>
          <p className="text-sm opacity-70">Everything the factory keeps for you, as one file. A secret scan runs first.</p>
        </div>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || preview === null || blocked} onClick={() => void download()}>
          {busy ? <span className="loading loading-spinner loading-xs" /> : null}
          Download bundle
        </button>
      </div>

      {preview === null ? (
        <p className="text-sm opacity-60">Looking at what is here...</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="table table-sm">
              <thead>
                <tr>
                  <th>Part</th>
                  <th className="text-right">Files</th>
                  <th className="text-right">Size</th>
                </tr>
              </thead>
              <tbody>
                {sortParts(preview.parts).map((p) => {
                  const label = partLabel(p.name);
                  return (
                    <tr key={p.name}>
                      <td>
                        <div className="font-medium">{label.title}</div>
                        {label.hint ? <div className="text-xs opacity-60">{label.hint}</div> : null}
                      </td>
                      <td className="text-right tabular-nums">{p.files}</td>
                      <td className="whitespace-nowrap text-right tabular-nums">{formatBytes(p.bytes)}</td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <th>Total</th>
                  <th className="text-right tabular-nums">{preview.files}</th>
                  <th className="whitespace-nowrap text-right tabular-nums">{formatBytes(preview.bytes)}</th>
                </tr>
              </tfoot>
            </table>
          </div>

          {preview.left_out.length > 0 ? (
            <p className="text-sm">
              <span className="font-medium">Left out on purpose:</span>{" "}
              {preview.left_out.map((n, i) => (
                <span key={n}>
                  {i > 0 ? ", " : ""}
                  <code>{n}</code> <span className="opacity-60">({LEFT_OUT_REASON[n] ?? "machine-local"})</span>
                </span>
              ))}
              .
            </p>
          ) : null}

          {blocked ? (
            <div role="alert" className="alert alert-error alert-soft items-start text-sm">
              <div className="space-y-1">
                <p className="font-medium">The secret scan found something, so nothing can be exported yet.</p>
                <ul className="list-inside list-disc">
                  {preview.findings.map((f) => (
                    <li key={`${f.path}:${f.line}:${f.rule}`} className="break-all">
                      <code>
                        {f.path}:{f.line}
                      </code>{" "}
                      ({f.rule})
                    </li>
                  ))}
                </ul>
                <p>Remove the secret from that file, then reload this page. The command line has an override if you really mean it.</p>
              </div>
            </div>
          ) : (
            <p className="text-sm text-success">The secret scan found nothing.</p>
          )}

          <p className="text-xs opacity-70">
            The bundle has the plans, notes and gate decisions that agents wrote, and the Claude account files you adopted. The scan reads text only, so look at uploaded images, PDFs and videos yourself before sharing the file.
          </p>
          <details className="text-sm">
            <summary className="cursor-pointer font-medium">Restore it on another machine</summary>
            <pre className="mt-2 overflow-x-auto rounded-box bg-base-200 p-3 text-xs">
              {"factory import software-factory-DATE.tar.gz --home ~/.software-factory\nfactory doctor"}
            </pre>
            <p className="mt-2 text-xs opacity-70">The target must be empty. Import checks every file against the bundle before it writes anything, and then lists the projects that still need a checkout on that machine.</p>
          </details>
        </>
      )}
    </section>
  );
}

function ToolsCard({ rows, onChanged, onError, onDone }: { rows: ToolRow[] | null; onChanged(rows: ToolRow[]): void; onError(t: string): void; onDone(t: string): void }) {
  const [busy, setBusy] = useState(false);

  async function pin() {
    setBusy(true);
    try {
      onChanged((await send<{ rows: ToolRow[] }>("POST", "/api/tools/pin")).rows);
      onDone("Pinned the versions in use");
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const moved = (rows ?? []).filter((r) => r.state === "changed" || r.state === "missing");

  return (
    <section className={CARD} aria-labelledby="tools-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="tools-title" className="text-lg font-semibold">
            Tool versions
          </h2>
          <p className="text-sm opacity-70">The factory reads the output of these tools, so it is checked against particular versions. Pinned versions travel with an export.</p>
        </div>
        <button type="button" className="btn btn-sm" disabled={busy || rows === null || !canPin(rows)} onClick={() => void pin()}>
          {busy ? <span className="loading loading-spinner loading-xs" /> : null}
          Pin the versions in use
        </button>
      </div>

      {rows === null ? (
        <p className="text-sm opacity-60">Checking...</p>
      ) : (
        <>
          {moved.length > 0 ? (
            <div role="alert" className="alert alert-warning alert-soft text-sm">
              <span>Something is not what was pinned. Check that missions and the gate still work, then pin the versions again.</span>
            </div>
          ) : null}
          <div className="overflow-x-auto">
            <table className="table table-sm">
              <thead>
                <tr>
                  <th>Tool</th>
                  <th>Installed</th>
                  <th>Pinned</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.name}>
                    <td className="whitespace-nowrap font-medium">{TOOL_LABEL[r.name]}</td>
                    <td className="font-mono text-xs">{r.now ?? "none"}</td>
                    <td className="font-mono text-xs">{r.pinned ?? "none"}</td>
                    <td className="text-right">
                      <span className={`badge badge-sm whitespace-nowrap ${TOOL_STATE[r.state].cls}`}>{TOOL_STATE[r.state].text}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

/** How the site-wide search behaves: where it looks, how it orders results, and how many it shows. Saved in config/settings.yaml. */
function SearchCard({ settings, onChanged, onError, onDone }: { settings: SettingsView; onChanged(s: SettingsView): void; onError(t: string): void; onDone(t: string): void }) {
  const [draft, setDraft] = useState<SearchSettings>(settings.search);
  const [busy, setBusy] = useState(false);
  const toggle = (s: SearchSource) => setDraft({ ...draft, sources: draft.sources.includes(s) ? draft.sources.filter((x) => x !== s) : [...draft.sources, s] });
  const same = JSON.stringify(draft) === JSON.stringify(settings.search);

  async function save() {
    setBusy(true);
    try {
      const next = await send<SettingsView>("PUT", "/api/settings", { search: draft });
      onChanged(next);
      setDraft(next.search);
      onDone("Search preferences saved");
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={CARD} aria-labelledby="search-title">
      <div>
        <h2 id="search-title" className="text-lg font-semibold">
          Search
        </h2>
        <p className="text-sm opacity-70">What the search box (press / or Ctrl+K) looks in, and how it answers.</p>
      </div>
      <fieldset className="flex flex-wrap gap-x-5 gap-y-2">
        <legend className="mb-1 text-sm font-medium">Look in</legend>
        {ALL_SOURCES.map((s) => (
          <label key={s} className="flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" className="checkbox checkbox-sm" checked={draft.sources.includes(s)} onChange={() => toggle(s)} />
            {SOURCE_LABEL[s]}
          </label>
        ))}
      </fieldset>
      <div className="flex flex-wrap items-center gap-4">
        <label className="flex items-center gap-2 text-sm">
          Order
          <select className="select select-sm" value={draft.sort} onChange={(e) => setDraft({ ...draft, sort: e.target.value === "newest" ? "newest" : "relevance" })}>
            <option value="relevance">Best match</option>
            <option value="newest">Newest</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          Results
          <input type="number" min={1} max={50} className="input input-sm w-20" value={draft.limit} onChange={(e) => setDraft({ ...draft, limit: Math.min(50, Math.max(1, Math.trunc(Number(e.target.value)) || 1)) })} />
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" className="checkbox checkbox-sm" checked={draft.include_bodies} onChange={(e) => setDraft({ ...draft, include_bodies: e.target.checked })} />
          Search inside plans, notes and skill text
        </label>
      </div>
      <p className="text-xs opacity-60">Activity is off by default. Turn it on to find what the factory did.</p>
      <button type="button" className="btn btn-sm" disabled={busy || same || draft.sources.length === 0} onClick={() => void save()}>
        Save
      </button>
    </section>
  );
}

function SettingsCard({ settings, onChanged, onError, onDone }: { settings: SettingsView; onChanged(s: SettingsView): void; onError(t: string): void; onDone(t: string): void }) {
  const [port, setPort] = useState(String(settings.port));
  const [busy, setBusy] = useState(false);
  const parsed = parsePort(port);
  const runningPort = Number(window.location.port) || null;

  async function save(body: object, done: string) {
    setBusy(true);
    try {
      onChanged(await send<SettingsView>("PUT", "/api/settings", body));
      onDone(done);
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const { missions } = settings;
  return (
    <section className={CARD} aria-labelledby="settings-title">
      <div>
        <h2 id="settings-title" className="text-lg font-semibold">
          Settings
        </h2>
        <p className="text-sm opacity-70">
          Kept in <code className="break-all">config/settings.yaml</code> in the factory home. This page only changes what is harmless or makes the factory safer.
        </p>
      </div>

      <div className="space-y-1">
        <label className="text-sm font-medium" htmlFor="port">
          Port
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <input id="port" className={`input input-sm w-28 ${port !== "" && parsed === null ? "input-error" : ""}`} inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} aria-invalid={port !== "" && parsed === null} />
          <button type="button" className="btn btn-sm" disabled={busy || parsed === null || parsed === settings.port} onClick={() => parsed !== null && void save({ port: parsed }, "Saved. The new port is used the next time the factory starts")}>
            Save
          </button>
        </div>
        <p className="text-xs opacity-60">
          Between 1024 and 65535. It is used the next time you start the factory{runningPort !== null && runningPort !== settings.port ? `, and this one is running on ${runningPort}` : ""}.
        </p>
      </div>

      <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-[12rem_1fr]">
        <dt className="font-medium">Worker program</dt>
        <dd className="min-w-0">
          <code className="break-all">{missions.harness}</code>
          <span className="block text-xs opacity-60">Only set by editing the file, because it decides what runs unattended.</span>
        </dd>

        <dt className="font-medium">Real workers</dt>
        <dd className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`badge badge-sm ${missions.real_workers_confirmed ? "badge-warning" : "badge-ghost"}`}>{missions.real_workers_confirmed ? "Allowed" : "Not allowed"}</span>
            {missions.real_workers_confirmed ? (
              <button type="button" className="btn btn-xs" disabled={busy} onClick={() => void save({ missions: { real_workers_confirmed: false } }, "Real workers are off again")}>
                Turn off
              </button>
            ) : null}
          </div>
          <span className="block text-xs opacity-60">{missions.real_workers_confirmed ? "Coding agents run as workers, unattended." : "Turn them on from the Pipeline page, where the warning is."}</span>
        </dd>

        <dt className="font-medium">Permission prompts</dt>
        <dd className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`badge badge-sm ${missions.permission_mode === "auto" ? "badge-ghost" : "badge-warning"}`}>{missions.permission_mode === "auto" ? "Claude Code's own" : "Skipped"}</span>
            {missions.permission_mode === "skip-permissions" ? (
              <button type="button" className="btn btn-xs" disabled={busy} onClick={() => void save({ missions: { permission_mode: "auto" } }, "Workers ask for permission again")}>
                Ask again
              </button>
            ) : null}
          </div>
          <span className="block text-xs opacity-60">{missions.permission_mode === "auto" ? "Workers keep Claude Code's permission prompts." : "Workers are launched with --dangerously-skip-permissions."}</span>
        </dd>

        <dt className="font-medium">Factory home</dt>
        <dd className="min-w-0 break-all">
          <code>{settings.home}</code>
        </dd>

        <dt className="font-medium">Version</dt>
        <dd>{settings.version}</dd>
      </dl>
    </section>
  );
}
