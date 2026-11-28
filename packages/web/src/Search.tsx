import type { SearchHit, SearchSource } from "@factory/core";
import { Fragment, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { SOURCE_LABEL, addRecent, browserLocal, readRecent, splitSnippet } from "./search-ui";
import { errorMessage } from "./skills-ui";

/** Site-wide search. It opens with / or Ctrl/Cmd+K, asks the server after a short pause, and drops an answer that a newer typing has made old. */
export function Search({ open, onClose }: { open: boolean; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recent, setRecent] = useState<string[]>(() => readRecent(browserLocal()));
  const [active, setActive] = useState(0);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  useEffect(() => {
    const query = q.trim();
    if (!open || query === "") {
      setHits(null);
      setError(null);
      return;
    }
    const ctl = new AbortController();
    const t = setTimeout(() => {
      api<{ hits: SearchHit[] }>(`/api/search?q=${encodeURIComponent(query)}`, ctl.signal)
        .then((r) => {
          setHits(r.hits);
          setActive(0);
          setError(null);
        })
        .catch((err) => {
          if (!ctl.signal.aborted) setError(errorMessage(err));
        });
    }, 200);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [q, open]);

  function go(hit: SearchHit) {
    setRecent(addRecent(browserLocal(), q.trim()));
    onClose();
    // Setting the fragment again to the same value does nothing, so a result for the page that is open is opened by a change of address that is seen.
    if (window.location.hash === hit.hash) window.dispatchEvent(new HashChangeEvent("hashchange"));
    else window.location.hash = hit.hash;
  }

  return (
    <dialog ref={ref} className="modal modal-top" aria-label="Search" onClose={onClose}>
      <div className="modal-box mx-auto mt-16 w-11/12 max-w-2xl space-y-3">
        <input
          type="search"
          className="input w-full"
          placeholder="Search projects, work items, references, workspace, skills"
          aria-label="Search the factory"
          value={q}
          maxLength={200}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") setActive((a) => Math.min(a + 1, (hits?.length ?? 1) - 1));
            else if (e.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
            else if (e.key === "Enter" && hits?.[active]) go(hits[active] as SearchHit);
          }}
          // biome-ignore lint/a11y/noAutofocus: the box is what the person opened this to type in
          autoFocus
        />
        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            {error}
          </div>
        ) : null}
        {hits === null && !error ? (
          recent.length > 0 ? (
            <div className="flex flex-wrap gap-2" aria-label="Recent searches">
              {recent.map((r) => (
                <button key={r} type="button" className="badge badge-outline cursor-pointer" onClick={() => setQ(r)}>
                  {r}
                </button>
              ))}
            </div>
          ) : (
            <p className="text-sm opacity-60">Type to search. Every word has to match.</p>
          )
        ) : null}
        {hits !== null && hits.length === 0 ? <p className="py-4 text-center text-sm opacity-60">Nothing found.</p> : null}
        {hits !== null && hits.length > 0 ? (
          <ul className="max-h-[60vh] space-y-1 overflow-y-auto" aria-label="Results">
            {hits.map((h, i) => (
              <li key={`${h.source}:${h.id}`}>
                <button type="button" className={`w-full rounded-box p-2 text-left ${i === active ? "bg-base-200" : "hover:bg-base-200"}`} onClick={() => go(h)}>
                  <span className="flex items-center gap-2">
                    <span className="badge badge-sm badge-ghost">{SOURCE_LABEL[h.source as SearchSource]}</span>
                    <span className="truncate font-medium">{h.title}</span>
                  </span>
                  {h.snippet ? (
                    <span className="mt-1 block break-words text-xs opacity-70">
                      {splitSnippet(h.snippet).map((p, n) => (
                        <Fragment key={`${n}-${p.text}`}>{p.mark ? <mark>{p.text}</mark> : p.text}</Fragment>
                      ))}
                    </span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <form method="dialog" className="modal-backdrop">
        <button type="submit" aria-label="Close search" />
      </form>
    </dialog>
  );
}
