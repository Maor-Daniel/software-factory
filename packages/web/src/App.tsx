import { useEffect, useState } from "react";
import { Activity } from "./Activity";
import { UNAUTHORIZED_EVENT, api, captureToken } from "./api";
import { Claude } from "./Claude";
import { Dashboard } from "./Dashboard";
import { Pipeline } from "./Pipeline";
import { countNeedsYou, onItemEvents, titleWithCount } from "./pipeline-ui";
import { Projects } from "./Projects";
import { References } from "./References";
import { Settings } from "./Settings";
import { Skills } from "./Skills";

type PageId = "dashboard" | "projects" | "pipeline" | "skills" | "claude" | "activity" | "references" | "settings";

interface NavItem {
  label: string;
  page: PageId;
}

const NAV: NavItem[] = [
  { label: "Dashboard", page: "dashboard" },
  { label: "Projects", page: "projects" },
  { label: "Pipeline", page: "pipeline" },
  { label: "Skills", page: "skills" },
  { label: "Claude account", page: "claude" },
  { label: "Activity", page: "activity" },
  { label: "References", page: "references" },
  { label: "Export & settings", page: "settings" },
];

const HASH: Record<PageId, string> = { dashboard: "#/", projects: "#/projects", pipeline: "#/pipeline", skills: "#/skills", claude: "#/claude", activity: "#/activity", references: "#/references", settings: "#/settings" };

const SCREENS: Record<PageId, () => React.JSX.Element> = {
  dashboard: Dashboard,
  projects: Projects,
  pipeline: Pipeline,
  skills: Skills,
  claude: Claude,
  activity: Activity,
  references: References,
  settings: Settings,
};

function pageFromHash(): PageId {
  return (Object.keys(HASH) as PageId[]).find((p) => HASH[p] === window.location.hash) ?? "dashboard";
}

export function App() {
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  // True when the server turned down the token this page had, as opposed to there never having been one.
  const [turnedDown, setTurnedDown] = useState(false);
  const [page, setPage] = useState<PageId>(pageFromHash);
  const Screen = SCREENS[page];
  const [needsYou, setNeedsYou] = useState(0);

  // Items waiting for a person, kept fresh from the item events so the nav and the tab title show it from any screen.
  useEffect(() => {
    if (!token) return;
    let stopped = false;
    const load = () =>
      api<{ items: Parameters<typeof countNeedsYou>[0] }>("/api/items").then(
        (r) => !stopped && setNeedsYou(countNeedsYou(r.items)),
        () => undefined,
      );
    void load();
    const off = onItemEvents(() => void load());
    return () => {
      stopped = true;
      off();
    };
  }, [token]);

  useEffect(() => {
    document.title = titleWithCount(needsYou);
  }, [needsYou]);

  useEffect(() => {
    setToken(captureToken());
    setPage(pageFromHash());
    setReady(true);
    const onHash = () => setPage(pageFromHash());
    const onUnauthorized = () => {
      setTurnedDown(true);
      setToken(null);
    };
    window.addEventListener("hashchange", onHash);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => {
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
          {!ready ? null : !token ? <MissingToken turnedDown={turnedDown} /> : <Screen />}
        </main>
      </div>
      <div className="drawer-side">
        <label htmlFor="nav-drawer" aria-label="Close navigation" className="drawer-overlay" />
        <aside className="menu bg-base-100 min-h-full w-64 p-4 border-r border-base-300">
          <div className="px-2 pb-4 text-lg font-bold">Software Factory</div>
          <ul className="space-y-1">
            {NAV.map((item) => {
              const href = HASH[item.page];
              return (
                <li key={item.label}>
                  <a href={href} className={item.page === page ? "menu-active" : undefined} aria-current={item.page === page ? "page" : undefined}>
                    {item.label}
                    {item.page === "pipeline" && needsYou > 0 ? (
                      <span className="badge badge-sm badge-warning ml-auto" role="img" aria-label={`${needsYou} waiting for you`}>
                        {needsYou}
                      </span>
                    ) : null}
                  </a>
                </li>
              );
            })}
          </ul>
        </aside>
      </div>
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
