import type { DeckMeta, DeckState, DocumentCandidate, DocumentPick } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { isPicked, pickedRows, pickedSummary, pickedTotals, picksOf, toggleEntry, togglePick } from "./documents-ui";
import { errorMessage, formatBytes } from "./skills-ui";
import { useBlobUrl } from "./useBlobUrl";

interface Props {
  deck: DeckMeta;
  /** Words to look for first, when the worker asked with a topic. */
  topic?: string;
  busy?: boolean;
  /** The documents were saved. `summary` is the person's choice in words, for telling the worker. */
  onSaved?(result: { deck: DeckMeta; state: DeckState }, summary: string): void;
  /** Inline in a question: saving also answers it. */
  answers?: boolean;
  /** Tells the worker what was chosen, as the person's next message. Without it the choice waits until the next message. */
  onTell?(summary: string): void;
}

interface Suggest {
  candidates: DocumentCandidate[];
  chosen: DocumentPick[];
}
interface Saved {
  skipped: { ref: string; path: string; reason: string }[];
  summary: string;
  result: { deck: DeckMeta; state: DeckState };
}

const KIND_LABEL: Record<string, string> = { image: "Image", pdf: "PDF", text: "Text", table: "Table", json: "JSON", video: "Video" };

/**
 * The library's documents for this deck, ranked by the topic, for the person to choose from. What is chosen is copied into the deck by the
 * server, which checks every choice again: this page only says what the person wants.
 */
export function DocumentPicker({ deck, topic = "", busy = false, onSaved, answers = false, onTell }: Props) {
  const base = `/api/presentations/${encodeURIComponent(deck.id)}`;
  const [query, setQuery] = useState(topic);
  const [data, setData] = useState<Suggest | null>(null);
  const [picks, setPicks] = useState<DocumentPick[]>(deck.documents ?? []);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const dirty = useRef(false);

  const load = useCallback(
    async (q: string, signal: AbortSignal) => {
      try {
        const got = await api<Suggest>(`${base}/documents/suggest${q.trim() === "" ? "" : `?q=${encodeURIComponent(q.trim())}`}`, signal);
        setData(got);
        setProblem(null);
        if (!dirty.current) setPicks(got.chosen);
      } catch (err) {
        if (!signal.aborted) setProblem(errorMessage(err));
      }
    },
    [base],
  );
  useEffect(() => {
    const controller = new AbortController();
    const t = setTimeout(() => void load(query, controller.signal), 250);
    return () => {
      clearTimeout(t);
      controller.abort();
    };
  }, [query, load]);

  const candidates = data?.candidates ?? [];
  const totals = pickedTotals(picks, candidates);
  const change = (next: DocumentPick[]) => {
    dirty.current = true;
    setSaved(null);
    setPicks(next);
  };

  async function save() {
    setSaving(true);
    setProblem(null);
    try {
      const res = await send<{ deck: DeckMeta; state: DeckState; skipped: Saved["skipped"] }>("PUT", `${base}/documents`, { documents: picks });
      const summary = pickedSummary(res.deck.documents ?? [], candidates);
      dirty.current = false;
      setPicks(res.deck.documents ?? []);
      setSaved({ skipped: res.skipped, summary, result: { deck: res.deck, state: res.state } });
      onSaved?.({ deck: res.deck, state: res.state }, summary);
      if (answers) onTell?.(summary);
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-3" aria-label="Documents for this deck">
      <p className="text-sm opacity-70">
        These come from your reference library, ranked by how well they fit the topic. Choose the ones the deck may draw on. Chosen files are copied into this deck and
        deleted with it. Choosing is optional: without documents, the worker uses only what you tell it.
      </p>
      <label className="input input-sm flex w-full items-center gap-2">
        <span className="sr-only">Search the library</span>
        <input type="search" dir="auto" className="grow" placeholder={`Search the library (now: ${topic || deck.company})`} value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      {problem ? (
        <div role="alert" className="alert alert-error text-sm">
          {problem}
        </div>
      ) : null}
      {data === null && !problem ? <p className="py-6 text-center text-sm opacity-60">Looking through the library...</p> : null}
      {data !== null && candidates.length === 0 ? (
        <p className="rounded-box border border-dashed border-base-300 p-6 text-center text-sm opacity-70">The library has no files to offer yet. Add some on the References page, then come back.</p>
      ) : null}
      <ul className="space-y-2">
        {candidates.map((c) => {
          const all = picksOf(c);
          const taken = all.filter((p) => isPicked(picks, p)).length;
          const expanded = open.has(c.ref);
          return (
            <li key={c.ref} className="rounded-box border border-base-300 bg-base-100">
              <div className="flex items-start gap-3 p-3">
                <Thumb candidate={c} />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex min-w-0 items-center gap-2 font-medium">
                      <input
                        type="checkbox"
                        className="checkbox checkbox-sm"
                        aria-label={`Choose all of ${c.title}`}
                        checked={taken === all.length && all.length > 0}
                        ref={(el) => {
                          if (el) el.indeterminate = taken > 0 && taken < all.length;
                        }}
                        onChange={() => change(toggleEntry(picks, c))}
                      />
                      <span className="truncate" dir="auto">
                        {c.title}
                      </span>
                    </label>
                    <span className="badge badge-soft badge-sm">{c.tree ? "Folder" : (KIND_LABEL[c.files[0]?.kind ?? ""] ?? "File")}</span>
                    <span className="text-xs opacity-60">
                      {c.tree ? `${c.fileCount} ${c.fileCount === 1 ? "file" : "files"}, ` : ""}
                      {formatBytes(c.bytes)}
                    </span>
                  </div>
                  <p className="text-xs opacity-70" dir="auto">
                    {c.reason}
                    {c.note ? ` - ${c.note}` : ""}
                  </p>
                  {c.tree ? (
                    <button type="button" className="btn btn-xs btn-ghost px-1" aria-expanded={expanded} onClick={() => setOpen((s) => (s.has(c.ref) ? new Set([...s].filter((x) => x !== c.ref)) : new Set([...s, c.ref])))}>
                      {expanded ? "Hide files" : `Show files${taken > 0 ? ` (${taken} chosen)` : ""}`}
                    </button>
                  ) : null}
                </div>
              </div>
              {c.tree && expanded ? (
                <ul className="divide-y divide-base-200 border-t border-base-200 text-sm">
                  {c.files.map((f) => {
                    const pick = { ref: c.ref, path: f.path };
                    return (
                      <li key={f.path} className="flex items-start gap-2 px-3 py-1.5">
                        <input type="checkbox" className="checkbox checkbox-xs mt-1" aria-label={`Choose ${f.path}`} checked={isPicked(picks, pick)} onChange={() => change(togglePick(picks, pick))} />
                        <div className="min-w-0 flex-1">
                          <span className="break-all font-mono text-xs">{f.path}</span>
                          <span className="ml-2 text-xs opacity-60">
                            {KIND_LABEL[f.kind] ?? f.kind}, {formatBytes(f.bytes)}
                          </span>
                          {f.description ? (
                            <p className="truncate text-xs opacity-70" dir="auto">
                              {f.description}
                            </p>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                  {c.fileCount > c.files.length ? <li className="px-3 py-1.5 text-xs opacity-60">{c.fileCount - c.files.length} more {c.fileCount - c.files.length === 1 ? "file" : "files"} in this folder. Search to bring them up.</li> : null}
                </ul>
              ) : null}
            </li>
          );
        })}
      </ul>

      <div className="sticky bottom-0 space-y-2 rounded-box border border-primary/40 bg-base-100 p-3 shadow" aria-label="Selected">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold">Selected</h3>
          <span className="badge badge-primary badge-sm" aria-live="polite">
            {totals.count}
          </span>
          <span className="text-xs opacity-60">{formatBytes(totals.bytes)}</span>
          <span className="flex-1" />
          {picks.length > 0 ? (
            <button type="button" className="btn btn-xs btn-ghost" onClick={() => change([])}>
              Clear
            </button>
          ) : null}
          <button type="button" className="btn btn-sm btn-primary" disabled={busy || saving || (!dirty.current && picks.length === 0 && (deck.documents?.length ?? 0) === 0)} onClick={() => void save()}>
            {saving ? "Saving..." : answers ? "Use these documents and tell the worker" : "Use these documents"}
          </button>
        </div>
        {busy ? <p className="text-xs opacity-70">The worker is busy. Documents can be saved when it is done.</p> : null}
        {picks.length > 0 ? (
          <ul className="flex flex-wrap gap-1">
            {pickedRows(picks, candidates).map((r) => (
              <li key={`${r.pick.ref}:${r.pick.path ?? ""}`} className="badge badge-soft gap-1">
                <span className="max-w-48 truncate" dir="auto">
                  {r.name || r.title}
                </span>
                <button type="button" className="opacity-60 hover:opacity-100" aria-label={`Take ${r.name || r.title} off`} onClick={() => change(togglePick(picks, r.pick))}>
                  x
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs opacity-60">Nothing chosen yet.</p>
        )}
        {saved ? (
          <div role="status" className={`alert alert-soft text-sm ${saved.skipped.length > 0 ? "alert-warning" : "alert-success"}`}>
            <div className="space-y-1">
              <p>{saved.result.deck.documents?.length ?? 0} documents are in the deck folder.</p>
              {saved.skipped.map((s) => (
                <p key={`${s.ref}:${s.path}`}>
                  Left out {s.path || s.ref}: {s.reason}
                </p>
              ))}
              {!answers && onTell ? (
                <button type="button" className="btn btn-xs btn-primary" disabled={busy} onClick={() => onTell(saved.summary)}>
                  Tell the worker
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** A picture for the card: the entry's own thumbnail, or the image itself when the entry is one image. Fetched with the token, shown from memory. */
function Thumb({ candidate }: { candidate: DocumentCandidate }) {
  const path = candidate.thumb ? (candidate.tree || candidate.kind !== "image" ? `/api/references/${encodeURIComponent(candidate.ref)}/thumb` : `/api/references/${encodeURIComponent(candidate.ref)}/file`) : null;
  const { url } = useBlobUrl(path);
  return (
    <div className="grid size-14 shrink-0 place-items-center overflow-hidden rounded-box bg-base-200 text-xs opacity-80" aria-hidden="true">
      {url ? <img src={url} alt="" className="size-full object-cover" /> : <span>{candidate.tree ? "DIR" : (KIND_LABEL[candidate.files[0]?.kind ?? ""] ?? "FILE")}</span>}
    </div>
  );
}
