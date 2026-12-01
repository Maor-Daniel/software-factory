import type { AgentPromptState, PromptCheck, SkillBackup, SkillHealth } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { backupLabel, lineDiff } from "./presentation-ui";
import { errorMessage } from "./skills-ui";

type Tab = "prompt" | "skill";

/** What the presentation worker follows: its own prompt, and the skill it is told to run. Both are the person's to change. */
export function WorkerSettingsDialog({ onClose }: { onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<Tab>("prompt");
  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  return (
    <dialog ref={ref} className="modal" aria-labelledby="worker-settings-title" onClose={onClose}>
      <div className="modal-box flex max-h-[92vh] w-11/12 max-w-3xl flex-col gap-3 overflow-hidden">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="worker-settings-title" className="text-xl font-bold">
              Presentation worker
            </h2>
            <p className="text-sm opacity-70">Change how the worker behaves, and the skill it follows.</p>
          </div>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              &#10005;
            </button>
          </form>
        </div>
        <div role="tablist" className="tabs tabs-border">
          <button type="button" role="tab" aria-selected={tab === "prompt"} className={`tab ${tab === "prompt" ? "tab-active" : ""}`} onClick={() => setTab("prompt")}>
            Agent prompt
          </button>
          <button type="button" role="tab" aria-selected={tab === "skill"} className={`tab ${tab === "skill" ? "tab-active" : ""}`} onClick={() => setTab("skill")}>
            Skill
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{tab === "prompt" ? <PromptTab /> : <SkillTab />}</div>
      </div>
      <form method="dialog" className="modal-backdrop">
        <button type="submit" aria-label="Close dialog">
          close
        </button>
      </form>
    </dialog>
  );
}

function PromptTab() {
  const [state, setState] = useState<AgentPromptState | null>(null);
  const [text, setText] = useState("");
  const [showDiff, setShowDiff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    api<AgentPromptState>("/api/presentations/worker/prompt").then(
      (s) => (setState(s), setText(s.content)),
      (err) => setError(errorMessage(err)),
    );
  }, []);

  async function run(fn: () => Promise<AgentPromptState>, done: string) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const s = await fn();
      setState(s);
      setText(s.content);
      setNote(done);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (state === null) return error ? <div role="alert" className="alert alert-error text-sm">{error}</div> : <span className="loading loading-spinner" aria-label="Loading" />;
  const dirty = text !== state.content;
  const diff = showDiff ? lineDiff(state.default_content, text) : [];
  return (
    <div className="space-y-3">
      <p className="text-sm opacity-70">
        This is the worker's own prompt. It tells the worker to follow the skill and to ask you questions as forms. It is saved on this machine and not exported.{" "}
        <span className={`badge badge-sm ${state.is_default && !dirty ? "badge-ghost" : "badge-info badge-soft"}`}>{state.is_default && !dirty ? "Default" : "Changed from the default"}</span>
      </p>
      {state.update_available ? (
        <div role="status" className="alert alert-info alert-soft items-start text-sm">
          <div className="space-y-1">
            <p className="font-medium">A newer default prompt is available.</p>
            <p>
              Yours is version {state.version} and the default is version {state.default_version}. The newer one teaches the worker to ask which documents to use and to write a slide plan for your approval. Your edits are kept until you reset: look
              at the changes, then reset to take the new default, or copy what you need into your own.
            </p>
            <p className="opacity-70">The skill itself is outside the factory and has no plan step, so this prompt is what drives it.</p>
            <button type="button" className="btn btn-xs" aria-pressed={showDiff} onClick={() => setShowDiff(true)}>
              Show what changed
            </button>
          </div>
        </div>
      ) : null}
      {error ? <div role="alert" className="alert alert-error text-sm">{error}</div> : null}
      {note ? <div role="status" className="alert alert-success alert-soft text-sm">{note}</div> : null}
      <textarea className="textarea h-72 w-full font-mono text-xs" dir="auto" aria-label="Agent prompt" value={text} onChange={(e) => setText(e.target.value)} />
      <PromptCheckView text={text} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-sm btn-primary" disabled={busy || !dirty || text.trim() === ""} onClick={() => void run(() => send<AgentPromptState>("PUT", "/api/presentations/worker/prompt", { content: text }), "Saved. The next message the worker gets uses it.")}>
          Save
        </button>
        <button type="button" className="btn btn-sm" disabled={busy || (state.is_default && !dirty)} onClick={() => void run(() => send<AgentPromptState>("POST", "/api/presentations/worker/prompt/reset"), "Back to the default prompt.")}>
          Reset to default
        </button>
        <button type="button" className="btn btn-sm btn-ghost" aria-pressed={showDiff} onClick={() => setShowDiff((v) => !v)}>
          {showDiff ? "Hide changes" : "Show changes from the default"}
        </button>
      </div>
      {showDiff ? (
        <pre className="max-h-72 overflow-auto rounded-box bg-base-200 p-2 text-xs" aria-label="Changes from the default">
          {diff.every((l) => l.kind === "same") ? "No changes from the default." : null}
          {diff.every((l) => l.kind === "same")
            ? null
            : diff.map((l, i) => (
                <div key={i} className={l.kind === "add" ? "bg-success/20" : l.kind === "del" ? "bg-error/20" : "opacity-60"}>
                  {l.kind === "add" ? "+ " : l.kind === "del" ? "- " : "  "}
                  {l.text}
                </div>
              ))}
        </pre>
      ) : null}
    </div>
  );
}

/** Asks the server whether the text still teaches the worker the ask protocol. It never blocks a save: the person decides. */
function PromptCheckView({ text }: { text: string }) {
  const [check, setCheck] = useState<PromptCheck | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A new text means the old answer no longer applies. The check is asked for, and not run on every key.
  useEffect(() => {
    setCheck(null);
    setError(null);
  }, [text]);

  async function run() {
    try {
      setCheck(await send<PromptCheck>("POST", "/api/presentations/worker/prompt/check", { content: text }));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <div className="space-y-2">
      <button type="button" className="btn btn-xs" onClick={() => void run()}>
        Prompt check
      </button>
      {error ? <span className="ml-2 text-xs text-error">{error}</span> : null}
      {check?.ok ? <p className="text-xs text-success">The ask rules, the skill and the gates are all there.</p> : null}
      {check && !check.ok ? (
        <div role="status" className="alert alert-warning alert-soft items-start text-sm">
          <ul className="list-disc pl-5">
            {check.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

interface SkillState {
  health: SkillHealth;
  content: string | null;
  backups: SkillBackup[];
}

function SkillTab() {
  const [state, setState] = useState<SkillState | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [understood, setUnderstood] = useState(false);

  useEffect(() => {
    api<SkillState>("/api/presentations/worker/skill").then(
      (s) => (setState(s), setText(s.content ?? "")),
      (err) => setError(errorMessage(err)),
    );
  }, []);

  async function save() {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const r = await send<{ backups: SkillBackup[] }>("PUT", "/api/presentations/worker/skill", { content: text });
      setState((s) => (s ? { ...s, content: text, backups: r.backups } : s));
      setNote("Saved. The previous version was backed up first.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function restore(id: string) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const r = await send<{ content: string; backups: SkillBackup[] }>("POST", "/api/presentations/worker/skill/restore", { id });
      setState((s) => (s ? { ...s, content: r.content, backups: r.backups } : s));
      setText(r.content);
      setNote(`Restored the version from ${backupLabel(id)}. What was there before was backed up.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function peek(id: string) {
    try {
      const r = await api<{ content: string }>(`/api/presentations/worker/skill/backups/${encodeURIComponent(id)}`);
      setText(r.content);
      setNote(`Showing the version from ${backupLabel(id)}. Save to make it the skill, or restore it.`);
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  if (state === null) return error ? <div role="alert" className="alert alert-error text-sm">{error}</div> : <span className="loading loading-spinner" aria-label="Loading" />;
  const { health } = state;
  const dirty = state.content !== null && text !== state.content;
  return (
    <div className="space-y-3">
      <div role="note" className="alert alert-warning alert-soft items-start text-sm">
        <span>
          This is the real <code>{health.name}</code> skill in <span className="break-all font-mono text-xs">{health.dir}</span>. A change here changes every Claude session on this machine that uses it, not only this worker.
        </span>
      </div>
      <section aria-label="Skill setup" className="text-sm">
        <h3 className="font-semibold">Skill setup</h3>
        {health.complete ? (
          <p className="text-success">Complete: SKILL.md and every file it points to are there.</p>
        ) : health.installed ? (
          <p className="text-warning">
            Incomplete: the worker cannot build a deck until these are present: <span className="break-words font-mono text-xs">{health.missing.join(", ")}</span>
          </p>
        ) : (
          <p className="text-error">Not installed. Nothing to edit until {health.name} is in {health.dir}.</p>
        )}
      </section>
      {error ? <div role="alert" className="alert alert-error text-sm">{error}</div> : null}
      {note ? <div role="status" className="alert alert-success alert-soft text-sm">{note}</div> : null}
      {health.installed ? (
        <>
          <textarea className="textarea h-72 w-full font-mono text-xs" dir="auto" aria-label="SKILL.md" value={text} onChange={(e) => setText(e.target.value)} />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="checkbox checkbox-sm" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
            I understand this changes the skill for every session
          </label>
          <div className="flex gap-2">
            <button type="button" className="btn btn-sm btn-primary" disabled={busy || !dirty || !understood} onClick={() => void save()}>
              Save SKILL.md
            </button>
            <button type="button" className="btn btn-sm" disabled={!dirty} onClick={() => setText(state.content ?? "")}>
              Discard edits
            </button>
          </div>
          <section aria-label="Backups">
            <h3 className="text-sm font-semibold">Backups</h3>
            {state.backups.length === 0 ? <p className="text-xs opacity-60">None yet. One is taken before every save.</p> : null}
            <ul className="divide-y divide-base-200 text-sm">
              {state.backups.map((b) => (
                <li key={b.id} className="flex items-center justify-between gap-2 py-1.5">
                  <span>{backupLabel(b.id)}</span>
                  <span className="flex gap-1">
                    <button type="button" className="btn btn-xs btn-ghost" onClick={() => void peek(b.id)}>
                      View
                    </button>
                    <button type="button" className="btn btn-xs" disabled={busy || !understood} onClick={() => void restore(b.id)}>
                      Restore
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : null}
    </div>
  );
}
