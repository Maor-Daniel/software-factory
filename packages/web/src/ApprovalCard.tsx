import { useMemo, useState } from "react";
import { send } from "./api";
import { type UiApproval } from "./factory-chat-ui";
import { OUTCOME_TEXT, approvalTitle, collapseDiff, diffSummary, fileHref, wordDiff } from "./files-ui";
import { Markdown } from "./MarkdownView";
import { errorMessage } from "./skills-ui";

/**
 * One change Claude asks to make, shown inside the thread. While it waits it shows what would be saved, in a form a person can judge
 * (rendered text for a new Markdown file, the words that change for an edit), with the raw text a click away. Afterwards it is one line.
 */
export function ApprovalCard({ approval, project, conversation, onUndone }: { approval: UiApproval; project: string | null; conversation: string; onUndone?: () => void }) {
  if (approval.outcome !== null) return <Result approval={approval} project={project} onUndone={onUndone} />;
  if (approval.view === null) return null;
  return <Waiting approval={approval} view={approval.view} conversation={conversation} />;
}

function Waiting({ approval, view, conversation }: { approval: UiApproval; view: NonNullable<UiApproval["view"]>; conversation: string }) {
  const [raw, setRaw] = useState(false);
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const isEdit = view.before !== null && view.before !== view.after;
  const parts = useMemo(() => (isEdit ? wordDiff(view.before ?? "", view.after) : []), [isEdit, view.before, view.after]);
  const summary = diffSummary(parts);
  const shown = useMemo(() => collapseDiff(parts), [parts]);
  const markdown = /\.(md|markdown)$/i.test(view.path);

  async function answer(decision: "allow" | "deny") {
    setBusy(decision);
    setProblem(null);
    try {
      await send("POST", `/api/chat/conversations/${encodeURIComponent(conversation)}/approvals/${encodeURIComponent(approval.id)}`, { decision });
    } catch (err) {
      setProblem(errorMessage(err));
      setBusy(null);
    }
  }

  return (
    <section className="space-y-3 rounded-box border border-warning/60 bg-warning/5 p-3" aria-label={approvalTitle(view)}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="badge badge-warning badge-sm">Needs you</span>
        <h3 className="min-w-0 break-all text-sm font-semibold">{approvalTitle(view)}</h3>
      </div>
      {view.problem ? (
        <div role="alert" className="alert alert-warning alert-soft py-2 text-sm">
          {view.problem} It cannot be saved as asked, so the safe answer is No.
        </div>
      ) : null}
      {raw ? (
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-200 p-3 font-mono text-xs">{view.after === "" ? "(empty)" : view.after}</pre>
      ) : isEdit ? (
        <div className="space-y-1">
          <p className="text-xs opacity-70">
            {summary.added} {summary.added === 1 ? "word" : "words"} added, {summary.removed} removed. <span className="rounded bg-success/20 px-1">Added</span> <span className="rounded bg-error/20 px-1 line-through">Removed</span>
          </p>
          <div className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-100 p-3 text-sm leading-relaxed" data-testid="diff">
            {shown.map((p, i) =>
              p.kind === "same" ? (
                <span key={i}>{p.text}</span>
              ) : p.kind === "add" ? (
                <ins key={i} className="rounded bg-success/20 no-underline">
                  {p.text}
                </ins>
              ) : (
                <del key={i} className="rounded bg-error/20">
                  {p.text}
                </del>
              ),
            )}
          </div>
        </div>
      ) : markdown ? (
        <div className="max-h-72 overflow-auto rounded-box bg-base-100 p-3">
          <Markdown source={view.after} />
        </div>
      ) : (
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-100 p-3 text-sm">{view.after === "" ? "(empty)" : view.after}</pre>
      )}
      {problem ? (
        <div role="alert" className="alert alert-error alert-soft py-2 text-sm">
          {problem}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-sm btn-primary" disabled={busy !== null || Boolean(view.problem)} onClick={() => void answer("allow")}>
          {busy === "allow" ? "Saving..." : "Allow"}
        </button>
        <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void answer("deny")}>
          {busy === "deny" ? "Declining..." : "Deny"}
        </button>
        <button type="button" className="btn btn-sm btn-ghost ml-auto" aria-pressed={raw} onClick={() => setRaw((r) => !r)}>
          {raw ? "Show the readable view" : "Show the raw text"}
        </button>
      </div>
    </section>
  );
}

function Result({ approval, project, onUndone }: { approval: UiApproval; project: string | null; onUndone?: () => void }) {
  const [undone, setUndone] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const outcome = approval.outcome as NonNullable<UiApproval["outcome"]>;
  const saved = outcome === "saved";

  async function undo() {
    if (project === null || approval.change === null) return;
    setProblem(null);
    try {
      await send("POST", `/api/files/${encodeURIComponent(project)}/changes/${encodeURIComponent(approval.change)}/undo`);
      setUndone(true);
      onUndone?.();
    } catch (err) {
      setProblem(errorMessage(err));
    }
  }

  return (
    <div className={`flex flex-wrap items-center gap-2 rounded-box border px-3 py-2 text-sm ${saved ? "border-success/40 bg-success/5" : "border-base-300 bg-base-200/40"}`}>
      <span className={`badge badge-sm ${saved ? "badge-success" : "badge-ghost"}`}>{undone ? "Undone" : OUTCOME_TEXT[outcome]}</span>
      <span className="min-w-0 break-all">{approval.path}</span>
      {saved && approval.action ? <span className="text-xs opacity-60">{approval.action === "created" ? "new file" : "edited"}</span> : null}
      {saved && !undone && project !== null ? (
        <span className="ml-auto flex gap-1">
          <a className="btn btn-xs" href={fileHref(project, approval.path)}>
            Open
          </a>
          {approval.change !== null ? (
            <button type="button" className="btn btn-xs" onClick={() => void undo()}>
              Undo
            </button>
          ) : null}
        </span>
      ) : null}
      {problem ? <span role="alert" className="w-full text-xs text-error">{problem}</span> : null}
    </div>
  );
}
