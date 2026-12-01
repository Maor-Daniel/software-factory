import type { AccountDetail } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { KIND_LABEL, itemUrl, patchLines } from "./claude-ui";
import { MarkdownEditor } from "./MarkdownView";
import { SecurityPanel } from "./SecurityPanel";
import { STATE, errorMessage, formatBytes } from "./skills-ui";

interface Props {
  id: string;
  onClose(): void;
  onChanged(): void;
  notify(kind: "success" | "error", text: string): void;
}

type Tab = "content" | "account" | "changes" | "security";

/** What each state means for this file, in words that say which way a decision goes. */
const STATE_HELP: Partial<Record<NonNullable<AccountDetail["row"]["state"]>, string>> = {
  missing: "The factory has this file, and the account does not.",
  outdated: "The factory's copy changed since it was installed. The account's file is untouched, so updating is safe.",
  drift: "The account's file was edited outside the factory. Take it into the factory to keep the edit, or replace it with the factory's copy.",
  conflict: "The account's file and the factory's copy both changed since they were last the same. One of them has to give way.",
  "foreign-copy": "The account already has a different file here, and the factory did not write it.",
};

export function ClaudeItemDialog({ id, onClose, onChanged, notify }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<AccountDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("content");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  // Set after "Adopt and edit", so the text opens ready to type in instead of as a preview.
  const [openInEditor, setOpenInEditor] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  const reload = useCallback(async () => {
    try {
      const d = await api<AccountDetail>(itemUrl(id));
      setDetail(d);
      setDraft(d.content ?? "");
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, [id]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  async function act(done: string, work: () => Promise<{ backup?: string | null } | unknown>, opts: { close?: boolean } = {}) {
    setBusy(true);
    setError(null);
    try {
      const res = (await work()) as { backup?: string | null } | undefined;
      // Whatever was confirmed is over once an action went through. The text is looked at again by the reload.
      setConfirmed(false);
      notify("success", res?.backup ? `${done}. A copy of what was replaced is kept at ${res.backup}` : done);
      onChanged();
      if (opts.close) ref.current?.close();
      else await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const row = detail?.row;
  const post = (path: string, body: object) => send("POST", `/api/claude/${path}`, { id, ...body });
  const state = row?.state ?? null;
  const dirty = !!row?.inStore && detail !== null && draft !== (detail.content ?? "");
  const confirmNeeded = !!row && (row.actions.includes("overwrite") || (row.actions.includes("uninstall") && (state === "drift" || state === "conflict")));
  const spinner = busy ? <span className="loading loading-spinner loading-xs" /> : null;

  return (
    <dialog ref={ref} className="modal" aria-labelledby="claude-item-title" onClose={onClose}>
      <div className="modal-box flex h-[min(90vh,48rem)] w-11/12 max-w-3xl flex-col gap-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 id="claude-item-title" className="truncate text-xl font-bold">
              {row?.name ?? "File"}
            </h2>
            {row ? (
              <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
                <span className="badge badge-ghost">{KIND_LABEL[row.kind]}</span>
                {state ? <span className={`badge ${STATE[state].cls}`}>{STATE[state].text}</span> : <span className="badge badge-ghost">{row.source === "linked" ? "Linked" : "Not carried yet"}</span>}
                {row.bytes !== null ? <span className="text-xs opacity-60">{formatBytes(row.bytes)}</span> : null}
              </div>
            ) : null}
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
            <p className="break-all text-xs opacity-60">
              In the account: <code>{row.targetPath}</code>
            </p>
            {state && STATE_HELP[state] ? <p className="text-sm">{STATE_HELP[state]}</p> : null}
            {row.note ? <p className="text-sm opacity-80">{row.note}</p> : null}
            {row.problems.length > 0 ? (
              <div role="alert" className="alert alert-warning alert-soft text-sm">
                <span>The factory cannot carry this file: it {row.problems.join(", ")}.</span>
              </div>
            ) : null}
            {row.warnings.map((w) => (
              <p key={w} className="text-xs text-warning">
                {w}
              </p>
            ))}

            <div role="tablist" className="tabs tabs-border">
              <TabButton id="content" tab={tab} setTab={setTab}>
                {row.inStore ? "Factory copy" : "Account file"}
                {dirty ? " *" : ""}
              </TabButton>
              {row.inStore ? (
                <TabButton id="account" tab={tab} setTab={setTab}>
                  Account file
                </TabButton>
              ) : null}
              {detail.patch ? (
                <TabButton id="changes" tab={tab} setTab={setTab}>
                  Differences
                </TabButton>
              ) : null}
              <TabButton id="security" tab={tab} setTab={setTab}>
                Security
              </TabButton>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
              {tab === "content" ? (
                detail.content === null ? (
                  <p className="py-6 text-center text-sm opacity-60">This file cannot be shown.</p>
                ) : (
                  <MarkdownEditor key={`${row.inStore}-${openInEditor}`} value={row.inStore ? draft : detail.content} onChange={row.inStore ? setDraft : undefined} label={row.inStore ? "Factory copy" : "Account file"} startEditing={openInEditor && row.inStore} />
                )
              ) : null}
              {tab === "account" ? (
                detail.account_content === null ? (
                  <p className="py-6 text-center text-sm opacity-60">The account has no such file.</p>
                ) : (
                  <MarkdownEditor key="account" value={detail.account_content} label="Account file" />
                )
              ) : null}
              {tab === "changes" && detail.patch ? <Patch patch={detail.patch} /> : null}
              {tab === "security" ? <SecurityPanel url={`/api/claude/item/security-review?id=${encodeURIComponent(id)}`} fixUrl="/api/claude/item/security-fix" postBody={{ id }} /> : null}
            </div>

            {error ? (
              <div role="alert" className="alert alert-error text-sm">
                {error}
              </div>
            ) : null}

            <div className="space-y-3 border-t border-base-300 pt-3">
              {confirmNeeded || row.actions.includes("pull") ? (
                <label className="flex cursor-pointer items-start gap-2 text-sm">
                  <input type="checkbox" className="checkbox checkbox-sm mt-0.5" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                  <span>I understand this replaces a file, and the two cannot be merged. A copy of what is replaced is kept on this machine.</span>
                </label>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {dirty ? (
                  <>
                    <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setDraft(detail.content ?? "")}>
                      Revert
                    </button>
                    <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void act(`Saved the factory's copy of ${row.name}`, () => send("PUT", "/api/claude/item", { id, content: draft }))}>
                      {spinner}Save the factory&apos;s copy
                    </button>
                  </>
                ) : null}
                {row.actions.includes("adopt") ? (
                  <>
                    <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void act(`Adopted ${row.name}`, () => post("adopt", {}))}>
                      {spinner}Adopt into the factory
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      title="Copy it into the factory and open it for editing"
                      onClick={() =>
                        void act(`Adopted ${row.name}. Edit it here, and install it when it is ready`, async () => {
                          await post("adopt", {});
                          setOpenInEditor(true);
                        })
                      }
                    >
                      Adopt and edit
                    </button>
                  </>
                ) : null}
                {row.actions.includes("install") ? (
                  <button type="button" className="btn btn-sm btn-primary" disabled={busy || dirty} title={dirty ? "Save your edits first" : undefined} onClick={() => void act(`Installed ${row.name}`, () => post("install", {}))}>
                    {spinner}
                    {state === "outdated" ? "Update the account" : "Install into the account"}
                  </button>
                ) : null}
                {row.actions.includes("pull") ? (
                  <button
                    type="button"
                    className={`btn btn-sm ${state === "drift" ? "btn-primary" : "btn-outline"}`}
                    disabled={busy || dirty || (state !== "drift" && !confirmed)}
                    title={dirty ? "Save or revert your edits first" : undefined}
                    onClick={() => void act(`Took ${row.name} into the factory`, () => post("pull", { overwrite: state !== "drift" ? true : undefined }))}
                  >
                    {spinner}Take the account&apos;s file
                  </button>
                ) : null}
                {row.actions.includes("overwrite") ? (
                  <button type="button" className="btn btn-sm btn-outline btn-warning" disabled={busy || dirty || !confirmed} onClick={() => void act(`Replaced ${row.name} in the account`, () => post("install", { overwrite: true }))}>
                    {spinner}Replace the account&apos;s file
                  </button>
                ) : null}
                {row.actions.includes("uninstall") ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost text-error disabled:opacity-40"
                    disabled={busy || (confirmNeeded && (state === "drift" || state === "conflict") && !confirmed)}
                    onClick={() => void act(`Removed ${row.name} from the account`, () => post("uninstall", { force: state === "drift" || state === "conflict" ? true : undefined }))}
                  >
                    {spinner}Remove from the account
                  </button>
                ) : null}
                {row.actions.includes("delete") ? (
                  <button type="button" className="btn btn-sm btn-ghost text-error disabled:opacity-40" disabled={busy} onClick={() => void act(`Deleted the factory's copy of ${row.name}`, () => send("DELETE", itemUrl(id)), { close: true })}>
                    Delete the factory&apos;s copy
                  </button>
                ) : null}
              </div>
            </div>
          </>
        ) : null}

        <div className="modal-action mt-0">
          <form method="dialog">
            <button type="submit" className="btn btn-sm">
              Close
            </button>
          </form>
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

/** A unified diff from the account's file to the factory's copy, with each side in its own colour. */
function Patch({ patch }: { patch: string }) {
  const lines = patchLines(patch);
  return (
    <div className="space-y-2">
      <p className="text-xs opacity-70">
        <span className="text-error">Red</span> lines are only in the account&apos;s file. <span className="text-success">Green</span> lines are only in the factory&apos;s copy.
      </p>
      <pre className="overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-200 p-3 text-xs">
        {lines.map((l, i) => (
          <div key={i} className={l.kind === "add" ? "text-success" : l.kind === "del" ? "text-error" : l.kind === "hunk" ? "opacity-50" : undefined}>
            {l.text || " "}
          </div>
        ))}
      </pre>
    </div>
  );
}

function TabButton({ id, tab, setTab, children }: { id: Tab; tab: Tab; setTab(t: Tab): void; children: React.ReactNode }) {
  return (
    <button type="button" role="tab" aria-selected={tab === id} className={`tab px-2 sm:px-3 ${tab === id ? "tab-active" : ""}`} onClick={() => setTab(id)}>
      {children}
    </button>
  );
}
