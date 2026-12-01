import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { CodeText } from "./CodeText";
import { canOrganizeFolder } from "./organize-ui";
import { FILTER_FROM, type Listing, childPath, crumbs, filterFolders, folderName, foldersUrl, footerFor, summary } from "./folders-ui";
import { errorMessage } from "./skills-ui";

interface Props {
  /** Where to open: a folder's path, or nothing for the home folder. */
  start: string;
  /** A git checkout was chosen. */
  onSelect(path: string): void;
  /** The person asked to put the open folder under git. */
  onMakeRepo?(path: string): void;
  /** Any folder can be chosen, not only a git checkout. For a folder that is only worked in, such as a working folder for chats. */
  anyFolder?: boolean;
  /** The person asked to sort the files of the open folder into sub-folders. Without it, the browser offers nothing of the kind. */
  onOrganize?(path: string): void;
}

function FolderIcon() {
  return (
    <svg aria-hidden="true" className="h-4 w-4 shrink-0 opacity-70" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
    </svg>
  );
}

function FooterBar({ listing, onSelect, onMakeRepo, onOrganize, go, anyFolder }: { listing: Listing; onSelect(path: string): void; onMakeRepo?(path: string): void; onOrganize?(path: string): void; go(path: string): void; anyFolder?: boolean }) {
  const foot = anyFolder ? { text: "Any folder can be the working folder.", useIt: true, checkout: null, makeRepo: false } : footerFor(listing);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-base-300 pt-2">
      <span className="min-w-0 flex-1 basis-56 text-xs opacity-80">
        <CodeText text={foot.text} />
      </span>
      <div className="flex shrink-0 flex-wrap gap-2">
        {foot.checkout !== null ? (
          <button type="button" className="btn btn-sm" onClick={() => go(foot.checkout as string)}>
            Go to {folderName(foot.checkout)}
          </button>
        ) : null}
        {foot.makeRepo ? (
          <button type="button" className="btn btn-sm" onClick={() => onMakeRepo?.(listing.path)}>
            Make it a git repository
          </button>
        ) : null}
        {onOrganize && canOrganizeFolder(listing) ? (
          <button type="button" className="btn btn-sm" onClick={() => onOrganize(listing.path)}>
            Organize this folder
          </button>
        ) : null}
        <button type="button" className="btn btn-primary btn-sm" disabled={!foot.useIt} onClick={() => onSelect(listing.path)}>
          Use this folder
        </button>
      </div>
    </div>
  );
}

/**
 * Find a git checkout by going through the folders of this machine, instead of typing where it is.
 * Only folders are shown, and picking one only fills in its path: nothing is registered until the form is sent.
 */
export function FolderBrowser({ start, onSelect, onMakeRepo, onOrganize, anyFolder }: Props) {
  const [target, setTarget] = useState(start.trim());
  const [showHidden, setShowHidden] = useState(false);
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState("");
  const listRef = useRef<HTMLUListElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const trailRef = useRef<HTMLDivElement>(null);
  // Set when a person moved to another folder, so that the keyboard follows them into it instead of being left on a button that is gone.
  const moved = useRef(false);

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    api<Listing>(foldersUrl(target, showHidden), abort.signal)
      .then((next) => {
        setListing(next);
        setError(null);
      })
      .catch((err) => {
        if (abort.signal.aborted) return;
        moved.current = false;
        setError(errorMessage(err));
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [target, showHidden]);

  // Once the folder is on screen: into its list, or onto the line that says it is empty.
  useEffect(() => {
    if (listing === null || !moved.current) return;
    moved.current = false;
    (listRef.current && listRef.current.childElementCount > 0 ? listRef.current : statusRef.current)?.focus();
  }, [listing]);

  // The end of a long path is the part that matters.
  useEffect(() => {
    const trail = trailRef.current;
    if (trail) trail.scrollLeft = trail.scrollWidth;
  }, [listing?.path]);

  function go(path: string) {
    moved.current = true;
    setFilter("");
    setTarget(path);
  }

  const shown = listing ? filterFolders(listing.folders, filter) : [];

  return (
    <div className="flex flex-col gap-2 rounded-box border border-base-300 bg-base-200/40 p-3" aria-busy={loading}>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-xs" onClick={() => go("")}>
          Home
        </button>
        <button type="button" className="btn btn-xs" onClick={() => listing?.parent != null && go(listing.parent)} disabled={listing?.parent == null || loading}>
          Up
        </button>
        <label className="ml-auto flex cursor-pointer items-center gap-2 text-xs">
          <input type="checkbox" className="checkbox checkbox-xs" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
          Show hidden folders
        </label>
      </div>

      {listing ? (
        <nav aria-label="Folder path" ref={trailRef} className="overflow-x-auto pb-1">
          <ol className="flex w-max items-center gap-1 font-mono text-xs">
            {crumbs(listing.path).map((c, i, all) => (
              <li key={c.path} className="flex items-center gap-1">
                {i > 1 ? <span aria-hidden="true" className="opacity-40">/</span> : null}
                {i === all.length - 1 ? (
                  <span aria-current="location" className="font-semibold">
                    {c.label}
                  </span>
                ) : (
                  <button type="button" className="link link-hover" onClick={() => go(c.path)}>
                    {c.label}
                  </button>
                )}
              </li>
            ))}
          </ol>
        </nav>
      ) : null}

      {error ? (
        <div role="alert" className="alert alert-error alert-soft text-sm">
          <span className="min-w-0 break-words">{error}</span>
          {listing === null ? (
            <button type="button" className="btn btn-xs" onClick={() => go("")}>
              Go to Home
            </button>
          ) : null}
        </div>
      ) : null}

      {listing && listing.folders.length >= FILTER_FROM ? (
        <input className="input input-sm w-full" type="search" placeholder="Filter these folders" aria-label="Filter these folders" value={filter} onChange={(e) => setFilter(e.target.value)} spellCheck={false} />
      ) : null}

      {listing ? (
        <>
          <ul ref={listRef} tabIndex={-1} aria-label="Folders" className={`max-h-64 overflow-y-auto rounded-box bg-base-100 p-1 outline-none empty:hidden ${loading ? "opacity-60" : ""}`}>
            {shown.map((f) => (
              <li key={f.name} className="flex items-center gap-2">
                <button type="button" className="btn btn-ghost btn-sm min-w-0 flex-1 justify-start gap-2 font-normal" onClick={() => go(childPath(listing.path, f.name))}>
                  <FolderIcon />
                  <span className="truncate" title={f.name}>
                    {f.name}
                  </span>
                  {f.link ? <span className="badge badge-ghost badge-xs shrink-0">link</span> : null}
                </button>
                {f.git ? <span className="badge badge-soft badge-success badge-sm shrink-0">git</span> : null}
                {f.git || anyFolder ? (
                  <button type="button" className="btn btn-primary btn-xs shrink-0" aria-label={`Select ${f.name}`} onClick={() => onSelect(childPath(listing.path, f.name))}>
                    Select
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          <p ref={statusRef} tabIndex={-1} role="status" className="text-xs opacity-70 outline-none">
            {summary(shown.length, listing, filter)}
          </p>
          <FooterBar listing={listing} onSelect={onSelect} onMakeRepo={onMakeRepo} onOrganize={onOrganize} go={go} anyFolder={anyFolder} />
        </>
      ) : loading ? (
        <div className="flex items-center gap-2 py-4 text-sm opacity-70" role="status">
          <span className="loading loading-spinner loading-xs" />
          Looking at the folders
        </div>
      ) : null}
    </div>
  );
}
