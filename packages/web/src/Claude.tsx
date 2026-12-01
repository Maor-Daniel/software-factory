import type { AccountOverview, AccountRow, ItemKind, PluginRow, SettingsFile } from "@factory/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, send } from "./api";
import { ClaudeItemDialog } from "./ClaudeItemDialog";
import { NewClaudeFileDialog } from "./NewClaudeFileDialog";
import { type ReviewAllAgentsEntry, reviewAllNote } from "./security-ui";
import { KIND_LABEL, KIND_TABS, loginExpiry, needsAttention, rowAction } from "./claude-ui";
import { STATE, errorMessage, formatBytes } from "./skills-ui";

interface Toast {
  kind: "success" | "error";
  text: string;
}

export function Claude() {
  const [data, setData] = useState<AccountOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<"all" | ItemKind>("all");
  const [open, setOpen] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<AccountOverview>("/api/claude"));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  const rows = useMemo(() => (data?.inventory.rows ?? []).filter((r) => tab === "all" || r.kind === tab), [data, tab]);

  async function runRow(row: AccountRow) {
    const action = rowAction(row);
    if (!action) return;
    if (action.action === "review") {
      setOpen(row.id);
      return;
    }
    setBusy(row.id);
    try {
      await send("POST", `/api/claude/${action.action}`, { id: row.id });
      setToast({ kind: "success", text: `${action.action === "adopt" ? "Adopted" : action.label === "Update" ? "Updated" : "Installed"} ${row.name}` });
      await load();
    } catch (err) {
      setToast({ kind: "error", text: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  }

  async function reviewAllAgents() {
    setBusy("review-all");
    try {
      const { results } = await send<{ results: ReviewAllAgentsEntry[] }>("POST", "/api/claude/security-review-all");
      setToast({ kind: "success", text: reviewAllNote(results, "agents") });
    } catch (err) {
      setToast({ kind: "error", text: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  }

  async function recordPlugins() {
    setBusy("plugins");
    try {
      const res = await send<{ recorded: unknown[] }>("POST", "/api/claude/plugins/record");
      setToast({ kind: "success", text: `Recorded ${res.recorded.length} plugin${res.recorded.length === 1 ? "" : "s"} by name and version` });
      await load();
    } catch (err) {
      setToast({ kind: "error", text: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Claude account</h1>
          <p className="text-sm opacity-70">Every worker and the gate run Claude Code on your subscription. The factory carries what the account holds.</p>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => void load()}>
          Refresh
        </button>
      </header>

      {loadError ? (
        <div role="alert" className="alert alert-error">
          {loadError}
        </div>
      ) : null}

      {data ? (
        <>
          <Status data={data} />

          <section className="space-y-3" aria-labelledby="files-title">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="files-title" className="text-lg font-semibold">
                Instructions, agents and commands
              </h2>
              <div className="flex items-center gap-3">
                <p className="text-xs opacity-60">{needsAttention(data.inventory.rows)} need a look</p>
                <button type="button" className="btn btn-sm" disabled={busy !== null} title="Reviews every agent file for security, one after the other" onClick={() => void reviewAllAgents()}>
                  {busy === "review-all" ? (
                    <>
                      <span className="loading loading-spinner loading-xs" /> Reviewing all...
                    </>
                  ) : (
                    "Review all agents"
                  )}
                </button>
                <button type="button" className="btn btn-sm btn-primary" onClick={() => setMaking(true)}>
                  New file
                </button>
              </div>
            </div>
            <div role="tablist" className="tabs tabs-border flex-nowrap overflow-x-auto">
              {KIND_TABS.map((t) => {
                const count = data.inventory.rows.filter((r) => t.id === "all" || r.kind === t.id).length;
                return (
                  <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={`tab whitespace-nowrap px-2 sm:px-3 ${tab === t.id ? "tab-active" : ""}`} onClick={() => setTab(t.id)}>
                    {t.label}
                    <span className="badge badge-sm badge-ghost ml-2">{count}</span>
                  </button>
                );
              })}
            </div>
            <div className="overflow-x-auto rounded-box bg-base-100 shadow">
              <table className="table">
                <thead>
                  <tr>
                    <th>File</th>
                    <th className="hidden sm:table-cell">State</th>
                    <th className="text-right">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="py-10 text-center text-sm opacity-60">
                        Nothing here yet.
                      </td>
                    </tr>
                  ) : null}
                  {rows.map((row) => {
                    const action = rowAction(row);
                    return (
                      <tr key={row.id} className="hover">
                        <td className="max-w-md">
                          <button type="button" className="link link-hover block max-w-full truncate text-left font-semibold" onClick={() => setOpen(row.id)}>
                            {row.name}
                          </button>
                          <div className="text-xs opacity-60">
                            {KIND_LABEL[row.kind]}
                            {row.bytes !== null ? ` · ${formatBytes(row.bytes)}` : ""}
                          </div>
                          {row.description ? <div className="line-clamp-2 text-xs opacity-70">{row.description}</div> : null}
                          {row.problems.length > 0 ? <div className="text-xs text-warning">Not carried: {row.problems[0]}</div> : row.note ? <div className="text-xs opacity-70">{row.note}</div> : null}
                          <div className="mt-2 sm:hidden">
                            <StateBadge row={row} />
                          </div>
                        </td>
                        <td className="hidden sm:table-cell">
                          <StateBadge row={row} />
                        </td>
                        <td className="text-right align-top sm:align-middle">
                          {action ? (
                            <button type="button" className={`btn btn-sm ${action.action === "review" ? "btn-outline" : "btn-primary"}`} disabled={busy === row.id} onClick={() => void runRow(row)}>
                              {busy === row.id ? <span className="loading loading-spinner loading-xs" /> : null}
                              {action.label}
                            </button>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {data.inventory.notes.map((n) => (
              <p key={n} className="text-xs opacity-60">
                {n}
              </p>
            ))}
          </section>

          <Plugins data={data} busy={busy === "plugins"} onRecord={() => void recordPlugins()} />
          <Settings files={data.settings} />
        </>
      ) : loadError ? null : (
        <div className="py-10 text-center text-sm opacity-60">Loading...</div>
      )}

      {making && data ? (
        <NewClaudeFileDialog
          // CLAUDE.md is one file, so it is only offered when neither the account nor the factory has it.
          kinds={data.inventory.rows.some((r) => r.kind === "claude-md") ? ["agent", "command"] : ["agent", "command", "claude-md"]}
          onClose={() => setMaking(false)}
          onCreated={(id, name) => {
            setToast({ kind: "success", text: `Made ${name}. Install it into the account when it is ready.` });
            void load();
            setOpen(id);
          }}
        />
      ) : null}
      {open ? <ClaudeItemDialog key={open} id={open} onClose={() => setOpen(null)} onChanged={() => void load()} notify={(kind, text) => setToast({ kind, text })} /> : null}

      {toast ? (
        <div className="toast toast-end z-50">
          <div role="status" className={`alert ${toast.kind === "success" ? "alert-success" : "alert-error"}`}>
            <span>{toast.text}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function StateBadge({ row }: { row: AccountRow }) {
  if (row.state) return <span className={`badge badge-sm sm:badge-md ${STATE[row.state].cls}`}>{STATE[row.state].text}</span>;
  return <span className={`badge badge-sm sm:badge-md ${row.source === "linked" ? "badge-soft badge-info" : "badge-ghost"}`}>{row.source === "linked" ? "Linked" : "Not carried yet"}</span>;
}

function Status({ data }: { data: AccountOverview }) {
  const { login } = data;
  const expiry = loginExpiry(login.expires_at);
  return (
    <section className="space-y-3 rounded-box bg-base-100 p-4 shadow" aria-labelledby="login-title">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="login-title" className="text-lg font-semibold">
          Sign-in
        </h2>
        {login.subscription ? (
          <span className="badge badge-soft badge-success">claude.ai subscription{login.plan ? `, ${login.plan}` : ""}</span>
        ) : (
          <span className={`badge badge-soft ${login.logged_in ? "badge-warning" : "badge-error"}`}>{login.logged_in ? "Not the subscription" : "Not signed in"}</span>
        )}
        {expiry ? <span className="text-xs opacity-60">expires {expiry}</span> : null}
      </div>
      {login.problem ? (
        <div role="alert" className="alert alert-warning alert-soft text-sm">
          <span className="min-w-0 break-words">{login.problem}</span>
        </div>
      ) : null}
      {data.api_env.length > 0 ? (
        <div role="alert" className={`alert alert-soft text-sm ${data.api_env_removed ? "alert-info" : "alert-warning"}`}>
          <span className="min-w-0 break-words">
            <b>{data.api_env.join(", ")}</b> {data.api_env.length === 1 ? "is" : "are"} set in the factory&apos;s environment.{" "}
            {data.api_env_removed
              ? "It is removed from workers and the gate, so they use the subscription."
              : "It is kept on purpose, so workers and the gate may bill an API account instead of the subscription."}
          </span>
        </div>
      ) : null}
      <p className="text-xs opacity-60">
        Claude folder: <code className="break-all">{data.config_dir}</code>. The factory asks Claude Code for the sign-in status and never reads a credential file.
      </p>
    </section>
  );
}

function Plugins({ data, busy, onRecord }: { data: AccountOverview; busy: boolean; onRecord(): void }) {
  const { plugins } = data;
  const installed = plugins.here.filter((p) => p.installed);
  return (
    <section className="space-y-3" aria-labelledby="plugins-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="plugins-title" className="text-lg font-semibold">
          Plugins
        </h2>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={onRecord}>
          {busy ? <span className="loading loading-spinner loading-xs" /> : null}
          Record installed plugins
        </button>
      </div>
      <p className="text-xs opacity-70">
        Plugins belong to their marketplace, so the factory never copies them. Recording writes their names and versions into the export, so a new machine knows what to install.
        {plugins.recorded_at ? ` Last recorded ${new Date(plugins.recorded_at).toLocaleString()}.` : ""}
      </p>
      <div className="rounded-box bg-base-100 p-4 shadow">
        {plugins.here.length === 0 ? <p className="text-sm opacity-60">No plugins are installed in this account.</p> : null}
        <ul className="divide-y divide-base-200">
          {plugins.here.map((p) => (
            <PluginItem key={p.id} plugin={p} />
          ))}
        </ul>
        {installed.length === 0 && plugins.here.length > 0 ? <p className="mt-2 text-xs opacity-60">These are only named in settings, and not installed.</p> : null}
      </div>
      {plugins.missing_here.length > 0 ? (
        <div role="alert" className="alert alert-warning alert-soft text-sm">
          <div>
            <b>Recorded on another machine, not installed here:</b> {plugins.missing_here.map((p) => `${p.name}${p.version ? ` ${p.version}` : ""}${p.marketplace ? ` from ${p.marketplace}` : ""}`).join(", ")}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function PluginItem({ plugin }: { plugin: PluginRow }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
      <span className="font-medium">{plugin.name}</span>
      {plugin.marketplace ? <span className="text-xs opacity-60">{plugin.marketplace}</span> : null}
      {plugin.version ? <span className="badge badge-sm badge-ghost">{plugin.version}</span> : null}
      {plugin.enabled === true ? <span className="badge badge-sm badge-soft badge-success">Enabled</span> : plugin.enabled === false ? <span className="badge badge-sm badge-ghost">Disabled</span> : null}
      {!plugin.installed ? <span className="badge badge-sm badge-soft badge-warning">Not installed</span> : null}
      {plugin.skills.length > 0 ? <span className="min-w-0 text-xs opacity-60">Skills: {plugin.skills.join(", ")}</span> : null}
    </li>
  );
}

function Settings({ files }: { files: SettingsFile[] }) {
  const present = files.filter((f) => f.present);
  return (
    <section className="space-y-3" aria-labelledby="settings-title">
      <h2 id="settings-title" className="text-lg font-semibold">
        Settings
      </h2>
      <p className="text-xs opacity-70">Settings hold permissions, hooks and environment variables. The factory shows their shape, never a value, and never writes or exports them.</p>
      {present.length === 0 ? <p className="rounded-box bg-base-100 p-4 text-sm opacity-60 shadow">No settings files in this account.</p> : null}
      {present.map((f) => (
        <div key={f.file} className="space-y-2 rounded-box bg-base-100 p-4 shadow">
          <div className="flex flex-wrap items-center gap-2">
            <code className="text-sm font-semibold">{f.file}</code>
            {f.error ? <span className="badge badge-sm badge-soft badge-error">{f.error}</span> : <span className="text-xs opacity-60">{f.entries.filter((e) => !e.path.includes(".")).length} settings</span>}
          </div>
          {f.flags.map((flag) => (
            <div key={flag} role="alert" className="alert alert-warning alert-soft text-sm">
              <span className="min-w-0 break-words">{flag}</span>
            </div>
          ))}
          {f.env_names.length > 0 ? (
            <p className="text-xs">
              <span className="opacity-60">Environment variables set: </span>
              {f.env_names.map((n) => (
                <code key={n} className="mr-2 break-all">
                  {n}
                </code>
              ))}
            </p>
          ) : null}
          {f.hook_events.length > 0 ? (
            <p className="text-xs">
              <span className="opacity-60">Hook events: </span>
              {f.hook_events.join(", ")}
            </p>
          ) : null}
          {f.entries.length > 0 ? (
            <details>
              <summary className="cursor-pointer text-xs opacity-70">Keys and their kinds</summary>
              <ul className="mt-2 space-y-0.5 text-xs">
                {f.entries.map((e) => (
                  <li key={e.path} className="flex flex-wrap gap-x-2">
                    <code className="break-all">{e.path}</code>
                    <span className="opacity-60">
                      {e.kind}
                      {e.size !== null ? `, ${e.size}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ))}
    </section>
  );
}
