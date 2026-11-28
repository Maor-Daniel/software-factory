import type { Inventory, SkillRow, SkillScope } from "@factory/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { hashParam } from "./search-ui";
import { type ReviewAllEntry, reviewAllNote } from "./security-ui";
import { api, send } from "./api";
import { ImportSkillDialog } from "./ImportSkillDialog";
import { NewSkillDialog } from "./NewSkillDialog";
import { SkillDialog } from "./SkillDialog";
import { SOURCE, STATE, errorMessage, primaryAction, sameScope, scopeId, scopeLabel, skillUrl } from "./skills-ui";

interface Toast {
  kind: "success" | "error";
  text: string;
}

export function Skills() {
  const [inv, setInv] = useState<Inventory | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [scope, setScope] = useState<SkillScope>({ kind: "global" });
  const [query, setQuery] = useState(() => hashParam("q"));
  const [open, setOpen] = useState<{ scope: SkillScope; name: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [making, setMaking] = useState(false);
  const [importing, setImporting] = useState(false);

  const load = useCallback(async () => {
    try {
      setInv(await api<Inventory>("/api/skills"));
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
    const t = setTimeout(() => setToast(null), 8000);
    return () => clearTimeout(t);
  }, [toast]);

  const info = inv?.scopes.find((s) => sameScope(s.scope, scope));
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (inv?.rows ?? [])
      .filter((r) => sameScope(r.scope, scope))
      .filter((r) => q === "" || r.name.toLowerCase().includes(q) || (r.description ?? "").toLowerCase().includes(q));
  }, [inv, scope, query]);

  async function reviewAll() {
    setBusy("review-all");
    try {
      const { results } = await send<{ results: ReviewAllEntry[] }>("POST", "/api/skills/security-review-all");
      setToast({ kind: "success", text: reviewAllNote(results) });
    } catch (err) {
      setToast({ kind: "error", text: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  }

  async function runPrimary(row: SkillRow) {
    const primary = primaryAction(row);
    if (!primary) return;
    if (primary.action === "overwrite") {
      setOpen({ scope: row.scope, name: row.name });
      return;
    }
    const key = `${scopeId(row.scope)}/${row.name}`;
    setBusy(key);
    try {
      await send("POST", `${skillUrl(row.scope, row.name)}/${primary.action}`, primary.action === "adopt" ? undefined : {});
      setToast({ kind: "success", text: `${primary.label === "Adopt" ? "Adopted" : primary.label === "Update" ? "Updated" : "Installed"} ${row.name}` });
      await load();
    } catch (err) {
      setToast({ kind: "error", text: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Skills</h1>
          <p className="text-sm opacity-70">
            The factory keeps one copy of each skill and installs it into the agent&apos;s skill folders.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn btn-sm btn-primary" disabled={!inv} onClick={() => setMaking(true)}>
            New skill
          </button>
          <button type="button" className="btn btn-sm" disabled={!inv} onClick={() => setImporting(true)}>
            Add skills
          </button>
          <button type="button" className="btn btn-sm" disabled={!inv || busy !== null} title="Reviews every skill for security, one after the other" onClick={() => void reviewAll()}>
            {busy === "review-all" ? (
              <>
                <span className="loading loading-spinner loading-xs" /> Reviewing all...
              </>
            ) : (
              "Review all"
            )}
          </button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => void load()}>
            Refresh
          </button>
        </div>
      </header>

      {loadError ? (
        <div role="alert" className="alert alert-error">
          {loadError}
        </div>
      ) : null}

      {inv ? (
        <>
          <div role="tablist" className="tabs tabs-border overflow-x-auto">
            {inv.scopes.map((s) => {
              const count = inv.rows.filter((r) => sameScope(r.scope, s.scope)).length;
              const active = sameScope(s.scope, scope);
              return (
                <button
                  key={scopeId(s.scope)}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`tab whitespace-nowrap ${active ? "tab-active" : ""}`}
                  onClick={() => setScope(s.scope)}
                >
                  {scopeLabel(s.scope)}
                  <span className="badge badge-sm badge-ghost ml-2">{count}</span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="min-w-0 text-sm opacity-70">
              {info?.targetDir ? (
                <>
                  Skill folder: <code className="break-all">{info.targetDir}</code>
                </>
              ) : (
                info?.note
              )}
            </p>
            <input
              type="search"
              className="input input-sm w-full sm:w-64"
              placeholder="Filter skills"
              aria-label="Filter skills"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <div className="overflow-x-auto rounded-box bg-base-100 shadow">
            <table className="table">
              <thead>
                <tr>
                  <th>Skill</th>
                  <th className="hidden sm:table-cell">Source</th>
                  <th className="hidden sm:table-cell">State</th>
                  <th className="text-right">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-10 text-center text-sm opacity-60">
                      {query ? "No skills match that filter." : "No skills here yet."}
                    </td>
                  </tr>
                ) : null}
                {rows.map((row) => {
                  const primary = primaryAction(row);
                  const key = `${scopeId(row.scope)}/${row.name}`;
                  return (
                    <tr key={key} className="hover">
                      <td className="max-w-md">
                        <button
                          type="button"
                          className="link link-hover block max-w-full truncate text-left font-semibold"
                          onClick={() => setOpen({ scope: row.scope, name: row.name })}
                        >
                          {row.name}
                        </button>
                        <div className="line-clamp-2 text-xs opacity-70">{row.description ?? row.note ?? ""}</div>
                        {!row.valid && row.source !== "other" && row.source !== "app-managed" ? (
                          <div className="text-xs text-warning">{row.problems[0]}</div>
                        ) : null}
                        {/* Below the sm breakpoint the Source and State columns are hidden, so the badges move here. */}
                        <div className="mt-2 flex flex-wrap gap-1 sm:hidden">
                          <span className={`badge badge-sm ${SOURCE[row.source].cls}`}>{SOURCE[row.source].text}</span>
                          {row.state ? <span className={`badge badge-sm ${STATE[row.state].cls}`}>{STATE[row.state].text}</span> : null}
                        </div>
                      </td>
                      <td className="hidden sm:table-cell">
                        <span className={`badge ${SOURCE[row.source].cls}`}>{SOURCE[row.source].text}</span>
                      </td>
                      <td className="hidden sm:table-cell">
                        {row.state ? (
                          <span className={`badge ${STATE[row.state].cls}`}>{STATE[row.state].text}</span>
                        ) : (
                          <span className="opacity-40">-</span>
                        )}
                      </td>
                      <td className="text-right align-top sm:align-middle">
                        {primary ? (
                          <button
                            type="button"
                            className={`btn btn-sm ${primary.action === "overwrite" ? "btn-outline" : "btn-primary"}`}
                            disabled={busy === key}
                            onClick={() => void runPrimary(row)}
                          >
                            {busy === key ? <span className="loading loading-spinner loading-xs" /> : null}
                            {primary.label}
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      ) : loadError ? null : (
        <div className="py-10 text-center text-sm opacity-60">Loading skills...</div>
      )}

      {open ? (
        <SkillDialog
          key={`${scopeId(open.scope)}/${open.name}`}
          target={open}
          onClose={() => setOpen(null)}
          onChanged={() => void load()}
          notify={(kind, text) => setToast({ kind, text })}
        />
      ) : null}

      {making ? (
        <NewSkillDialog
          scope={scope}
          onClose={() => setMaking(false)}
          onCreated={(name) => {
            setToast({ kind: "success", text: `Made ${name}. Install it when it is ready.` });
            void load();
            setOpen({ scope, name });
          }}
        />
      ) : null}

      {importing ? (
        <ImportSkillDialog
          scope={scope}
          onClose={() => setImporting(false)}
          onImported={(summary) => {
            setToast({ kind: "success", text: summary });
            void load();
          }}
        />
      ) : null}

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
