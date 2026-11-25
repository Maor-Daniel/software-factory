import type { SkillDetail, SkillScope } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { SOURCE, STATE, errorMessage, formatBytes, scopeLabel, skillUrl } from "./skills-ui";

type Tab = "md" | "files" | "changes";
type Confirm = "overwrite" | "uninstall" | "uninstall-force" | "delete";

interface Props {
  target: { scope: SkillScope; name: string };
  onClose(): void;
  onChanged(): void;
  notify(kind: "success" | "error", text: string): void;
}

const CHANGE_LABEL = { add: "added", change: "changed", remove: "removed" } as const;
const CHANGE_CLASS = { add: "badge-success", change: "badge-warning", remove: "badge-error" } as const;

export function SkillDialog({ target, onClose, onChanged, notify }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("md");
  const [draft, setDraft] = useState("");
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const url = skillUrl(target.scope, target.name);

  const reload = useCallback(async () => {
    try {
      const d = await api<SkillDetail>(url);
      setDetail(d);
      setDraft(d.skillMd ?? "");
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, [url]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);

  const row = detail?.row;
  const canEdit = row?.actions.includes("edit") ?? false;
  const dirty = canEdit && detail !== null && draft !== (detail.skillMd ?? "");
  const changeCount = detail?.diffs.length ?? 0;
  // The Changes tab disappears once the installed copy matches again; never leave an empty pane selected.
  const activeTab: Tab = tab === "changes" && changeCount === 0 ? "md" : tab;

  async function run(label: string, work: () => Promise<unknown>, closeAfter = false) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work();
      onChanged();
      if (closeAfter) {
        // The dialog is going away, so tell the user on the page behind it.
        notify("success", label);
        onClose();
      } else {
        setNotice(label);
        await reload();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  }

  const save = () => run(`Saved ${target.name}`, () => send("PUT", url, { content: draft }));

  return (
    <dialog ref={ref} className="modal" aria-labelledby="skill-title" onClose={onClose}>
      <div className="modal-box flex max-h-[90vh] w-11/12 max-w-4xl flex-col gap-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 id="skill-title" className="truncate text-xl font-bold">
              {target.name}
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <span className="badge badge-ghost">{scopeLabel(target.scope)}</span>
              {row ? <span className={`badge ${SOURCE[row.source].cls}`}>{SOURCE[row.source].text}</span> : null}
              {row?.state ? <span className={`badge ${STATE[row.state].cls}`}>{STATE[row.state].text}</span> : null}
            </div>
          </div>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              &#10005;
            </button>
          </form>
        </div>

        {loadError ? (
          <div role="alert" className="alert alert-error">
            {loadError}
          </div>
        ) : null}
        {!detail && !loadError ? <div className="py-10 text-center text-sm opacity-60">Loading...</div> : null}

        {detail && row ? (
          <>
            {row.description ? <p className="text-sm">{row.description}</p> : null}
            <div className="space-y-1 text-xs opacity-70">
              {row.targetPath ? (
                <div>
                  Folder: <code className="break-all">{row.targetPath}</code>
                </div>
              ) : null}
              {row.linkTarget ? (
                <div>
                  Links to: <code className="break-all">{row.linkTarget}</code>
                </div>
              ) : null}
              {row.note ? <div>{row.note}</div> : null}
            </div>
            {row.problems.length > 0 && row.source !== "other" ? (
              <div role="alert" className="alert alert-warning alert-soft text-sm">
                <ul className="list-disc pl-4">
                  {row.problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div role="tablist" className="tabs tabs-border">
              <TabButton id="md" tab={activeTab} setTab={setTab}>
                SKILL.md{dirty ? " *" : ""}
              </TabButton>
              <TabButton id="files" tab={activeTab} setTab={setTab}>
                Files <span className="badge badge-sm badge-ghost ml-2">{detail.files.length}</span>
              </TabButton>
              {changeCount > 0 ? (
                <TabButton id="changes" tab={activeTab} setTab={setTab}>
                  Changes <span className="badge badge-sm badge-warning ml-2">{changeCount}</span>
                </TabButton>
              ) : null}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {activeTab === "md" ? (
                detail.skillMd === null ? (
                  <p className="py-6 text-center text-sm opacity-60">No SKILL.md to show.</p>
                ) : canEdit ? (
                  <textarea
                    className="textarea textarea-bordered h-80 w-full font-mono text-xs leading-relaxed"
                    spellCheck={false}
                    aria-label="SKILL.md"
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                  />
                ) : (
                  <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-200 p-3 text-xs">{detail.skillMd}</pre>
                )
              ) : null}

              {activeTab === "files" ? (
                detail.files.length === 0 ? (
                  <p className="py-6 text-center text-sm opacity-60">No files to list.</p>
                ) : (
                  <table className="table table-sm">
                    <thead>
                      <tr>
                        <th>File</th>
                        <th className="text-right">Size</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.files.map((f) => (
                        <tr key={f.path}>
                          <td className="font-mono text-xs">
                            {f.path}
                            {f.executable ? <span className="badge badge-xs badge-ghost ml-2">executable</span> : null}
                          </td>
                          <td className="text-right text-xs opacity-70">{formatBytes(f.size)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              ) : null}

              {activeTab === "changes" ? (
                <div className="space-y-4">
                  <p className="text-sm opacity-70">What installing the factory copy would change in the skill folder.</p>
                  {detail.diffs.map((d) => (
                    <div key={d.path} className="overflow-hidden rounded-box border border-base-300">
                      <div className="flex items-center justify-between gap-2 bg-base-200 px-3 py-2">
                        <code className="break-all text-xs">{d.path}</code>
                        <span className={`badge badge-sm badge-soft ${CHANGE_CLASS[d.change]}`}>{CHANGE_LABEL[d.change]}</span>
                      </div>
                      {d.patch === null ? (
                        <p className="p-3 text-xs opacity-60">Binary or large file, no preview.</p>
                      ) : (
                        <Patch patch={d.patch} />
                      )}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>

            {error ? (
              <div role="alert" className="alert alert-error text-sm">
                {error}
              </div>
            ) : null}
            {notice ? (
              <div role="status" className="alert alert-success alert-soft text-sm">
                {notice}
              </div>
            ) : null}

            {confirm ? (
              <ConfirmPanel
                confirm={confirm}
                detail={detail}
                busy={busy}
                onCancel={() => setConfirm(null)}
                onConfirm={() => {
                  const base = skillUrl(target.scope, target.name);
                  if (confirm === "overwrite") return run(`Replaced ${target.name}`, () => send("POST", `${base}/install`, { overwrite: true }));
                  if (confirm === "delete") return run(`Deleted ${target.name} from the factory`, () => send("DELETE", base), true);
                  return run(`Removed ${target.name} from its skill folder`, () =>
                    send("POST", `${base}/uninstall`, confirm === "uninstall-force" ? { force: true } : {}),
                  );
                }}
              />
            ) : (
              <div className="modal-action mt-0 flex-wrap justify-between gap-2">
                <div className="flex flex-wrap gap-2">
                  {row.actions.includes("uninstall") ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost text-error"
                      onClick={() => setConfirm(row.state === "drift" || row.state === "conflict" ? "uninstall-force" : "uninstall")}
                    >
                      Uninstall
                    </button>
                  ) : null}
                  {row.actions.includes("delete") ? (
                    <button type="button" className="btn btn-sm btn-ghost text-error" onClick={() => setConfirm("delete")}>
                      Delete from factory
                    </button>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-2">
                  {dirty ? (
                    <>
                      <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setDraft(detail.skillMd ?? "")}>
                        Revert
                      </button>
                      <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void save()}>
                        Save SKILL.md
                      </button>
                    </>
                  ) : null}
                  {row.actions.includes("adopt") ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busy}
                      onClick={() => void run(`Adopted ${target.name}`, () => send("POST", `${url}/adopt`))}
                    >
                      Adopt into factory
                    </button>
                  ) : null}
                  {row.actions.includes("install") ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busy || dirty}
                      title={dirty ? "Save your edits first" : undefined}
                      onClick={() => void run(`Installed ${target.name}`, () => send("POST", `${url}/install`, {}))}
                    >
                      {row.state === "outdated" ? "Update installed copy" : row.state === "in-sync" ? "Track install" : "Install"}
                    </button>
                  ) : null}
                  {row.actions.includes("overwrite") ? (
                    <button type="button" className="btn btn-sm btn-warning" disabled={busy || dirty} onClick={() => setConfirm("overwrite")}>
                      Replace installed copy...
                    </button>
                  ) : null}
                  <form method="dialog">
                    <button type="submit" className="btn btn-sm">
                      Close
                    </button>
                  </form>
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
      <form method="dialog" className="modal-backdrop">
        <button type="submit" aria-label="Close dialog">
          close
        </button>
      </form>
    </dialog>
  );
}

function TabButton({ id, tab, setTab, children }: { id: Tab; tab: Tab; setTab(t: Tab): void; children: React.ReactNode }) {
  return (
    <button type="button" role="tab" aria-selected={tab === id} className={`tab ${tab === id ? "tab-active" : ""}`} onClick={() => setTab(id)}>
      {children}
    </button>
  );
}

function ConfirmPanel({
  confirm,
  detail,
  busy,
  onCancel,
  onConfirm,
}: {
  confirm: Confirm;
  detail: SkillDetail;
  busy: boolean;
  onCancel(): void;
  onConfirm(): void;
}) {
  const copy = {
    overwrite: {
      title: "Replace the installed copy?",
      body: detail.plan?.reason ?? "The installed copy will be replaced by the factory copy.",
      button: "Replace installed copy",
    },
    uninstall: {
      title: "Remove from the skill folder?",
      body: "The folder is deleted from the agent's skill folder. The factory keeps its own copy.",
      button: "Uninstall",
    },
    "uninstall-force": {
      title: "Remove and discard outside edits?",
      body: "This folder was changed outside the factory. Removing it loses those changes. The factory keeps its own copy.",
      button: "Remove and discard edits",
    },
    delete: {
      title: "Delete the factory copy?",
      body: "The factory forgets this skill. Nothing is removed from any skill folder.",
      button: "Delete from factory",
    },
  }[confirm];
  const changes = confirm === "overwrite" ? (detail.plan?.changes ?? []) : [];

  return (
    <div role="alertdialog" aria-labelledby="confirm-title" className="rounded-box border border-warning/50 bg-warning/10 p-4">
      <h3 id="confirm-title" className="font-semibold">
        {copy.title}
      </h3>
      <p className="mt-1 text-sm">{copy.body}</p>
      {changes.length > 0 ? (
        <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto text-xs">
          {changes.map((c) => (
            <li key={c.path} className="flex items-center gap-2">
              <span className={`badge badge-xs badge-soft ${CHANGE_CLASS[c.change]}`}>{CHANGE_LABEL[c.change]}</span>
              <code className="break-all">{c.path}</code>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn btn-sm btn-warning" disabled={busy} onClick={onConfirm}>
          {busy ? <span className="loading loading-spinner loading-xs" /> : null}
          {copy.button}
        </button>
      </div>
    </div>
  );
}

/** A unified diff, one coloured line per line of the patch. The "Index:" and file header lines are dropped. */
function Patch({ patch }: { patch: string }) {
  const lines = patch.split("\n");
  const start = lines.findIndex((l) => l.startsWith("@@"));
  const body = start === -1 ? lines : lines.slice(start);
  return (
    <pre className="max-h-64 overflow-auto p-0 text-xs leading-relaxed">
      {body.map((line, i) => {
        const cls = line.startsWith("+")
          ? "bg-success/15"
          : line.startsWith("-")
            ? "bg-error/15"
            : line.startsWith("@@")
              ? "bg-base-200 opacity-70"
              : "";
        return (
          <div key={i} className={`whitespace-pre px-3 ${cls}`}>
            {line === "" ? " " : line}
          </div>
        );
      })}
    </pre>
  );
}
