import type { DreamerPromptState, PromptCheck } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { lineDiff } from "./presentation-ui";
import { errorMessage } from "./skills-ui";

/** Dreamer's own prompt: how it asks, what it records, and what it may look up. It is the person's to change, and is not exported. */
export function DreamerPromptDialog({ onClose }: { onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState<DreamerPromptState | null>(null);
  const [text, setText] = useState("");
  const [check, setCheck] = useState<PromptCheck | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);
  useEffect(() => {
    api<DreamerPromptState>("/api/dreams/worker/prompt").then(
      (s) => (setState(s), setText(s.content)),
      (err) => setError(errorMessage(err)),
    );
  }, []);
  // A new text means the old check no longer applies.
  useEffect(() => setCheck(null), [text]);

  async function run(fn: () => Promise<DreamerPromptState>, done: string) {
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

  async function runCheck() {
    try {
      setCheck(await send<PromptCheck>("POST", "/api/dreams/worker/prompt/check", { content: text }));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  const dirty = state !== null && text !== state.content;
  const diff = showDiff && state ? lineDiff(state.default_content, text) : [];
  const unchanged = diff.every((l) => l.kind === "same");
  return (
    <dialog ref={ref} className="modal" aria-labelledby="dreamer-prompt-title" onClose={onClose}>
      <div className="modal-box flex max-h-[92vh] w-11/12 max-w-3xl flex-col gap-3 overflow-y-auto">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="dreamer-prompt-title" className="text-xl font-bold">
              Dreamer prompt
            </h2>
            <p className="text-sm opacity-70">How Dreamer asks, what it records, and what it may look up. Saved on this machine and not exported.</p>
          </div>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              &#10005;
            </button>
          </form>
        </div>
        {state === null && !error ? <span className="loading loading-spinner" aria-label="Loading" /> : null}
        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            {error}
          </div>
        ) : null}
        {note ? (
          <div role="status" className="alert alert-success alert-soft text-sm">
            {note}
          </div>
        ) : null}
        {state ? (
          <>
            <textarea className="textarea h-72 w-full font-mono text-xs" dir="auto" aria-label="Dreamer prompt" value={text} onChange={(e) => setText(e.target.value)} />
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="btn btn-sm btn-primary" disabled={busy || !dirty || text.trim() === ""} onClick={() => void run(() => send<DreamerPromptState>("PUT", "/api/dreams/worker/prompt", { content: text }), "Saved. The next message Dreamer gets uses it.")}>
                Save
              </button>
              <button type="button" className="btn btn-sm" disabled={busy || (state.is_default && !dirty)} onClick={() => void run(() => send<DreamerPromptState>("POST", "/api/dreams/worker/prompt/reset"), "Back to the default prompt.")}>
                Reset to default
              </button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => void runCheck()}>
                Prompt check
              </button>
              <button type="button" className="btn btn-sm btn-ghost" aria-pressed={showDiff} onClick={() => setShowDiff((v) => !v)}>
                {showDiff ? "Hide changes" : "Show changes from the default"}
              </button>
              <span className={`badge badge-sm ${state.is_default && !dirty ? "badge-ghost" : "badge-info badge-soft"}`}>{state.is_default && !dirty ? "Default" : "Changed from the default"}</span>
            </div>
            {check?.ok ? <p className="text-xs text-success">The question rules, the dream block and all seven topics are there.</p> : null}
            {check && !check.ok ? (
              <div role="status" className="alert alert-warning alert-soft items-start text-sm">
                <ul className="list-disc pl-5">
                  {check.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {showDiff ? (
              <pre className="max-h-72 overflow-auto rounded-box bg-base-200 p-2 text-xs" aria-label="Changes from the default">
                {unchanged
                  ? "No changes from the default."
                  : diff.map((l, i) => (
                      <div key={i} className={l.kind === "add" ? "bg-success/20" : l.kind === "del" ? "bg-error/20" : "opacity-60"}>
                        {l.kind === "add" ? "+ " : l.kind === "del" ? "- " : "  "}
                        {l.text}
                      </div>
                    ))}
              </pre>
            ) : null}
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
