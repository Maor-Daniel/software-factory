import { useEffect, useState } from "react";
import { Activity } from "./Activity";
import { UNAUTHORIZED_EVENT, captureToken } from "./api";
import { Changes } from "./Changes";
import { Claude } from "./Claude";
import { Dashboard } from "./Dashboard";
import { Pipeline } from "./Pipeline";
import { Projects } from "./Projects";
import { References } from "./References";
import { Search } from "./Search";
import { Settings } from "./Settings";
import { Skills } from "./Skills";
import { Workspace } from "./Workspace";
import { parseHash } from "./search-ui";

type PageId = "dashboard" | "projects" | "pipeline" | "workspace" | "skills" | "claude" | "activity" | "changes" | "references" | "settings";

interface NavItem {
  label: string;
  page: PageId;
}

const NAV: NavItem[] = [
  { label: "Dashboard", page: "dashboard" },
  { label: "Projects", page: "projects" },
  { label: "Pipeline", page: "pipeline" },
  { label: "Workspace", page: "workspace" },
  { label: "Skills", page: "skills" },
  { label: "Claude account", page: "claude" },
  { label: "Activity", page: "activity" },
  { label: "Changes", page: "changes" },
  { label: "References", page: "references" },
  { label: "Export & settings", page: "settings" },
];

const HASH: Record<PageId, string> = { dashboard: "#/", projects: "#/projects", pipeline: "#/pipeline", workspace: "#/workspace", skills: "#/skills", claude: "#/claude", activity: "#/activity", changes: "#/changes", references: "#/references", settings: "#/settings" };

const SCREENS: Record<PageId, () => React.JSX.Element> = {
  dashboard: Dashboard,
  projects: Projects,
  pipeline: Pipeline,
  workspace: Workspace,
  skills: Skills,
  claude: Claude,
  activity: Activity,
  changes: Changes,
  references: References,
  settings: Settings,
};

function pageFromHash(): PageId {
  // Only the part before a "?" names the page. What follows is for the page to start from, such as the entry to open.
  const { page } = parseHash(window.location.hash);
  return (Object.keys(HASH) as PageId[]).find((p) => HASH[p] === page) ?? "dashboard";
}

export function App() {
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  // True when the server turned down the token this page had, as opposed to there never having been one.
  const [turnedDown, setTurnedDown] = useState(false);
  const [page, setPage] = useState<PageId>(pageFromHash);
  const [searching, setSearching] = useState(false);
  // A change of address starts the screen afresh, so a link to the page that is already open still opens what it names.
  const [visit, setVisit] = useState(0);
  const Screen = SCREENS[page];

  useEffect(() => {
    setToken(captureToken());
    setPage(pageFromHash());
    setReady(true);
    const onHash = () => {
      setPage(pageFromHash());
      setVisit((v) => v + 1);
    };
    const onUnauthorized = () => {
      setTurnedDown(true);
      setToken(null);
    };
    const onKey = (e: KeyboardEvent) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement | null)?.tagName ?? "") || (e.target as HTMLElement | null)?.isContentEditable;
      if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey)) {
        e.preventDefault();
        setSearching(true);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("hashchange", onHash);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    };
  }, []);

  return (
    <div className="drawer lg:drawer-open min-h-screen bg-base-200">
      <input id="nav-drawer" type="checkbox" className="drawer-toggle" />
      <div className="drawer-content flex flex-col">
        <div className="navbar bg-base-100 border-b border-base-300 lg:hidden">
          <label htmlFor="nav-drawer" className="btn btn-ghost btn-square" aria-label="Open navigation">
            ☰
          </label>
          <span className="font-semibold">Software Factory</span>
        </div>
        <main className="mx-auto w-full max-w-6xl p-4 lg:p-8">
          {!ready ? null : !token ? <MissingToken turnedDown={turnedDown} /> : <Screen key={visit} />}
        </main>
      </div>
      <div className="drawer-side">
        <label htmlFor="nav-drawer" aria-label="Close navigation" className="drawer-overlay" />
        <aside className="menu bg-base-100 min-h-full w-64 p-4 border-r border-base-300">
          <div className="px-2 pb-4 text-lg font-bold">Software Factory</div>
          <button type="button" className="btn btn-sm btn-outline mb-3 w-full justify-between" onClick={() => setSearching(true)}>
            Search <kbd className="kbd kbd-sm">/</kbd>
          </button>
          <ul className="space-y-1">
            {NAV.map((item) => {
              const href = HASH[item.page];
              return (
                <li key={item.label}>
                  <a href={href} className={item.page === page ? "menu-active" : undefined} aria-current={item.page === page ? "page" : undefined}>
                    {item.label}
                  </a>
                </li>
              );
            })}
          </ul>
        </aside>
      </div>
      {token ? <Search open={searching} onClose={() => setSearching(false)} /> : null}
    </div>
  );
}

function MissingToken({ turnedDown }: { turnedDown: boolean }) {
  return (
    <div role="alert" className="alert alert-warning">
      <div className="space-y-1">
        <h1 className="font-bold">{turnedDown ? "The server did not accept this page's token" : "No API token"}</h1>
        <p className="text-sm">
          {turnedDown ? "The token was changed, or this address belongs to another factory. " : ""}
          Run <code>factory open</code> in a terminal and it opens the factory in your browser, already signed in. Or open the full URL that{" "}
          <code>factory serve</code> printed. It ends with <code>#token=...</code>, and that token is how this page proves it may talk to the server.
          After that the plain address works in any tab.
        </p>
      </div>
    </div>
  );
}
