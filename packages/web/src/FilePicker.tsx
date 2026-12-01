import type { FileEntry } from "@factory/core";
import { useEffect, useState } from "react";
import { api } from "./api";
import { baseName, parentOf } from "./files-ui";
import { errorMessage } from "./skills-ui";

const enc = encodeURIComponent;
type Hit = { path: string; name: string };

/** A small list under the composer: type to search the project's files, or browse folder by folder, and pick the ones to bring into the message. */
export function FilePicker({ project, chosen, limit, onPick, onClose }: { project: string; chosen: string[]; limit: number; onPick(path: string): void; onClose(): void }) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [dir, setDir] = useState("");
  const [entries, setEntries] = useState<FileEntry[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const searching = query.trim() !== "";

  useEffect(() => {
    if (!searching) return;
    let live = true;
    const t = setTimeout(() => {
      api<{ files: Hit[] }>(`/api/files/${enc(project)}/search?q=${enc(query.trim())}`).then(
        (r) => live && (setHits(r.files), setProblem(null)),
        (err) => live && setProblem(errorMessage(err)),
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [project, query, searching]);

  useEffect(() => {
    let live = true;
    setEntries(null);
    api<{ entries: FileEntry[] }>(`/api/files/${enc(project)}/list?path=${enc(dir)}`).then(
      (r) => live && (setEntries(r.entries), setProblem(null)),
      (err) => live && setProblem(errorMessage(err)),
    );
    return () => {
      live = false;
    };
  }, [project, dir]);

  const full = chosen.length >= limit;
  const pick = (path: string) => (
    <button type="button" className="flex w-full min-w-0 items-baseline gap-2 text-left" disabled={chosen.includes(path) || full} onClick={() => onPick(path)}>
      <span className="truncate font-medium">{baseName(path)}</span>
      <span className="min-w-0 flex-1 truncate text-xs opacity-60">{parentOf(path)}</span>
      {chosen.includes(path) ? <span className="badge badge-ghost badge-xs">added</span> : null}
    </button>
  );

  return (
    <div className="space-y-2 rounded-box border border-base-300 bg-base-100 p-2" role="dialog" aria-label="Attach files">
      <div className="flex items-center gap-2">
        <input autoFocus type="search" className="input input-sm input-bordered min-w-0 flex-1" placeholder="Search files by name" aria-label="Search files" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Escape" && onClose()} />
        <button type="button" className="btn btn-sm btn-ghost" onClick={onClose}>
          Done
        </button>
      </div>
      {full ? <p className="px-1 text-xs opacity-70">That is the most one message can carry ({limit}).</p> : null}
      {problem ? (
        <div role="alert" className="alert alert-error alert-soft py-1 text-xs">
          {problem}
        </div>
      ) : null}
      {!searching && dir !== "" ? (
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => setDir(parentOf(dir))}>
          ← {parentOf(dir) === "" ? "Project" : parentOf(dir)}
        </button>
      ) : null}
      <ul className="menu menu-sm max-h-56 w-full flex-nowrap overflow-y-auto p-0" aria-label={searching ? "Matching files" : dir === "" ? "Project files" : dir}>
        {searching ? (
          hits === null ? (
            <li className="px-3 py-2 text-xs opacity-60">Searching...</li>
          ) : hits.length === 0 ? (
            <li className="px-3 py-2 text-xs opacity-60">No file matches</li>
          ) : (
            hits.map((h) => <li key={h.path}>{pick(h.path)}</li>)
          )
        ) : entries === null ? (
          <li className="px-3 py-2 text-xs opacity-60">Loading...</li>
        ) : entries.length === 0 ? (
          <li className="px-3 py-2 text-xs opacity-60">Empty folder</li>
        ) : (
          entries.map((e) =>
            e.type === "dir" ? (
              <li key={e.path}>
                <button type="button" className="flex w-full items-center gap-2 text-left" onClick={() => setDir(e.path)}>
                  <span aria-hidden="true">▸</span>
                  <span className="truncate">{e.name}</span>
                </button>
              </li>
            ) : e.protected || e.type === "link" ? null : (
              <li key={e.path}>{pick(e.path)}</li>
            ),
          )
        )}
      </ul>
    </div>
  );
}
