import type { CatalogFile, CatalogFolder, FileCatalog } from "@factory/core";
import { useEffect, useMemo, useState } from "react";
import { fetchBlob } from "./api";
import { Markdown } from "./MarkdownView";
import {
  type FileKind,
  type Filters,
  KIND_ICON,
  KIND_LABEL,
  NO_FILTERS,
  type SortKey,
  ancestorsOf,
  clipPreview,
  folderContents,
  formatWhen,
  isFiltering,
  kindCounts,
  previewPath,
  visibleRows,
} from "./entry-files-ui";
import { formatBytes } from "./skills-ui";
import { useBlobUrl } from "./useBlobUrl";

type Selected = { type: "file"; path: string } | { type: "folder"; path: string } | null;

const SORTS: { key: SortKey; label: string }[] = [
  { key: "name", label: "Name" },
  { key: "size", label: "Size" },
  { key: "kind", label: "Kind" },
];

const kinds = (k: Partial<Record<FileKind, number>>) =>
  Object.entries(k)
    .map(([kind, n]) => `${n} ${KIND_LABEL[kind as FileKind].toLowerCase()}`)
    .join(", ");

/** The text of a file, fetched once per path. It is only ever shown as text. */
function useFileText(path: string | null): { text: string | null; failed: boolean } {
  const [state, setState] = useState<{ text: string | null; failed: boolean }>({ text: null, failed: false });
  useEffect(() => {
    setState({ text: null, failed: false });
    if (!path) return;
    let gone = false;
    const controller = new AbortController();
    fetchBlob(path, controller.signal)
      .then((blob) => blob.text())
      .then((text) => {
        if (!gone) setState({ text, failed: false });
      })
      .catch(() => {
        if (!gone) setState({ text: null, failed: true });
      });
    return () => {
      gone = true;
      controller.abort();
    };
  }, [path]);
  return state;
}

function Preview({ refId, file }: { refId: string; file: CatalogFile }) {
  const path = previewPath(refId, file.path);
  const media = file.kind === "image" || file.kind === "pdf" || file.kind === "video";
  const blob = useBlobUrl(media ? path : null);
  const textual = useFileText(media ? null : path);
  const failed = media ? blob.failed : textual.failed;
  const loading = media ? !blob.url && !blob.failed : textual.text === null && !textual.failed;
  if (failed) return <p className="py-4 text-sm opacity-60">The preview could not be loaded.</p>;
  if (loading) return <span className="loading loading-spinner loading-sm opacity-40" />;
  if (file.kind === "image" && blob.url) return <img src={blob.url} alt={file.name} className="mx-auto max-h-96 rounded-box object-contain" />;
  if (file.kind === "video" && blob.url) return <video src={blob.url} controls className="max-h-96 w-full rounded-box" />;
  if (file.kind === "pdf" && blob.url) return <iframe src={blob.url} title={file.name} className="h-96 w-full rounded-box bg-base-100" />;
  const { text, clipped } = clipPreview(textual.text ?? "");
  const isMarkdown = file.kind === "text" && file.name.toLowerCase().endsWith(".md");
  return (
    <>
      {isMarkdown ? (
        <div className="max-h-96 space-y-2 overflow-auto rounded-box bg-base-100 p-3 text-sm">
          <Markdown source={text} />
        </div>
      ) : (
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-100 p-3 text-xs">{text}</pre>
      )}
      {clipped ? <p className="text-xs opacity-60">Only the start of the file is shown.</p> : null}
    </>
  );
}

function FileDetail({ refId, file, onRemove, busy }: { refId: string; file: CatalogFile; onRemove(path: string): void; busy: boolean }) {
  return (
    <div className="space-y-3">
      <div>
        <h4 className="break-all text-sm font-semibold">{file.path}</h4>
        <p className="text-xs opacity-60">
          {KIND_LABEL[file.kind]}, {formatBytes(file.bytes)}, changed {formatWhen(file.mtime)}
        </p>
      </div>
      <p className="text-sm">{file.description || <span className="opacity-60">Nothing to say about this file from its content.</span>}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-xs btn-ghost text-error" disabled={busy} aria-label={`Remove ${file.path}`} onClick={() => onRemove(file.path)}>
          Remove
        </button>
      </div>
      <Preview key={file.path + file.mtime} refId={refId} file={file} />
    </div>
  );
}

function FolderDetail({ catalog, folder, onPick }: { catalog: FileCatalog; folder: CatalogFolder; onPick(s: Selected): void }) {
  const { folders, files } = folderContents(catalog, folder.path);
  return (
    <div className="space-y-3">
      <div>
        <h4 className="break-all text-sm font-semibold">{folder.path}/</h4>
        <p className="text-xs opacity-60">
          {folder.count} {folder.count === 1 ? "file" : "files"}, {formatBytes(folder.bytes)}: {kinds(folder.kinds)}
        </p>
      </div>
      <p className="text-sm">{folder.summary}</p>
      <ul className="divide-y divide-base-300 text-sm">
        {folders.map((f) => (
          <li key={f.path}>
            <button type="button" className="flex w-full items-baseline gap-2 py-1.5 text-left hover:bg-base-300/50" onClick={() => onPick({ type: "folder", path: f.path })}>
              <span aria-hidden="true">▸</span>
              <span className="min-w-0 break-all font-medium">{f.name}/</span>
              <span className="min-w-0 flex-1 truncate text-xs opacity-60">{f.summary}</span>
            </button>
          </li>
        ))}
        {files.map((f) => (
          <li key={f.path}>
            <button type="button" className="flex w-full items-baseline gap-2 py-1.5 text-left hover:bg-base-300/50" onClick={() => onPick({ type: "file", path: f.path })}>
              <span aria-hidden="true" className="w-4 text-center opacity-60">
                {KIND_ICON[f.kind]}
              </span>
              <span className="min-w-0 break-all">{f.name}</span>
              <span className="min-w-0 flex-1 truncate text-xs opacity-60">{f.description}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The files of a folder entry as a person browses them: a tree with what each file is about, search and kind chips, and a read-only preview.
 * Everything shown comes from uploaded files, so it is only ever put on the page as text.
 */
export function FilesBrowser({ refId, catalog, onRemove, busy }: { refId: string; catalog: FileCatalog; onRemove(path: string): void; busy: boolean }) {
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<Selected>(null);

  const rows = useMemo(() => visibleRows(catalog, open, filters), [catalog, open, filters]);
  const chips = useMemo(() => kindCounts(catalog.files), [catalog]);
  const filtering = isFiltering(filters);

  const file = selected?.type === "file" ? catalog.files.find((f) => f.path === selected.path) : undefined;
  const folder = selected?.type === "folder" ? catalog.folders.find((f) => f.path === selected.path) : undefined;
  // A file that is gone after a removal is no longer selected.
  useEffect(() => {
    if (selected && !file && !folder) setSelected(null);
  }, [selected, file, folder]);

  const toggle = (p: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });

  const pick = (s: Selected) => {
    setSelected(s);
    if (s) setOpen((prev) => new Set([...prev, ...ancestorsOf(s.type === "file" ? s.path : `${s.path}/x`)]));
  };

  if (catalog.count === 0) return <p className="py-3 text-sm opacity-60">No files yet.</p>;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          className="input input-sm min-w-40 flex-1"
          placeholder="Search names and what files are about"
          aria-label="Search files"
          value={filters.query}
          onChange={(e) => setFilters({ ...filters, query: e.target.value })}
        />
        <label className="flex items-center gap-1 text-xs">
          Sort
          <select className="select select-sm" aria-label="Sort files" value={filters.sort} onChange={(e) => setFilters({ ...filters, sort: e.target.value as SortKey })}>
            {SORTS.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by kind">
        {chips.map(({ kind, count }) => {
          const on = filters.kinds.has(kind);
          return (
            <button
              key={kind}
              type="button"
              aria-pressed={on}
              className={`badge cursor-pointer ${on ? "badge-primary" : "badge-ghost"}`}
              onClick={() => {
                const next = new Set(filters.kinds);
                if (on) next.delete(kind);
                else next.add(kind);
                setFilters({ ...filters, kinds: next });
              }}
            >
              {KIND_LABEL[kind]} {count}
            </button>
          );
        })}
        {filtering ? (
          <button type="button" className="badge badge-ghost cursor-pointer underline" onClick={() => setFilters({ ...NO_FILTERS, sort: filters.sort })}>
            Clear
          </button>
        ) : null}
      </div>
      {catalog.truncated ? <p className="text-xs text-warning">This entry is bigger than what is shown. The lists are a part of it.</p> : null}

      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <ul className="max-h-[28rem] min-h-24 overflow-y-auto rounded-box bg-base-200 p-1" aria-label="Files and folders">
          {rows.length === 0 ? <li className="p-3 text-sm opacity-60">No file matches.</li> : null}
          {rows.map((row) =>
            row.type === "folder" ? (
              <li key={`d:${row.folder.path}`} style={{ paddingLeft: row.depth * 14 }}>
                <div className={`flex items-start gap-1 rounded px-1 py-1 text-sm ${selected?.type === "folder" && selected.path === row.folder.path ? "bg-base-300" : ""}`}>
                  <button type="button" className="btn btn-xs btn-ghost px-1 text-sm" aria-expanded={row.open} aria-label={`${row.open ? "Collapse" : "Expand"} ${row.folder.name}`} onClick={() => toggle(row.folder.path)}>
                    {row.open ? "▾" : "▸"}
                  </button>
                  <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setSelected({ type: "folder", path: row.folder.path })}>
                    <span className="break-all font-medium">{row.folder.name}/</span>{" "}
                    <span className="text-xs opacity-60">
                      {row.folder.count} {row.folder.count === 1 ? "file" : "files"}, {formatBytes(row.folder.bytes)}
                    </span>
                    <span className="block truncate text-xs opacity-70">{row.folder.summary}</span>
                  </button>
                </div>
              </li>
            ) : (
              <li key={`f:${row.file.path}`} style={{ paddingLeft: row.depth * 14 }}>
                <button
                  type="button"
                  className={`flex w-full items-start gap-2 rounded px-1 py-1 text-left text-sm hover:bg-base-300/60 ${selected?.type === "file" && selected.path === row.file.path ? "bg-base-300" : ""}`}
                  onClick={() => pick({ type: "file", path: row.file.path })}
                >
                  <span aria-hidden="true" title={KIND_LABEL[row.file.kind]} className="w-5 shrink-0 text-center opacity-60">
                    {KIND_ICON[row.file.kind]}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="break-all">{filtering ? row.file.path : row.file.name}</span>
                    {row.file.description ? <span className="block truncate text-xs opacity-70">{row.file.description}</span> : null}
                  </span>
                  <span className="shrink-0 text-xs opacity-60">{formatBytes(row.file.bytes)}</span>
                </button>
              </li>
            ),
          )}
        </ul>

        <section className="min-h-24 min-w-0 rounded-box bg-base-200 p-3" aria-label="Details">
          {file ? (
            <FileDetail refId={refId} file={file} onRemove={onRemove} busy={busy} />
          ) : folder ? (
            <FolderDetail catalog={catalog} folder={folder} onPick={pick} />
          ) : (
            <p className="text-sm opacity-60">
              {catalog.count} {catalog.count === 1 ? "file" : "files"}, {formatBytes(catalog.bytes)}. Pick a file to see what it is about and a preview, or a folder for an overview.
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
