import { useEffect, useState } from "react";
import { Activity } from "./Activity";
import { captureToken } from "./api";
import { Claude } from "./Claude";
import { Dashboard } from "./Dashboard";
import { Pipeline } from "./Pipeline";
import { Projects } from "./Projects";
import { References } from "./References";
import { Skills } from "./Skills";

type PageId = "dashboard" | "projects" | "pipeline" | "skills" | "claude" | "activity" | "references";

interface NavItem {
  label: string;
  page?: PageId;
  /** Milestone that delivers the screen. Items without a screen yet are shown but disabled. */
  milestone?: string;
}

const NAV: NavItem[] = [
  { label: "Dashboard", page: "dashboard" },
  { label: "Projects", page: "projects" },
  { label: "Pipeline", page: "pipeline" },
  { label: "Skills", page: "skills" },
  { label: "Claude account", page: "claude" },
  { label: "Activity", page: "activity" },
  { label: "References", page: "references" },
  { label: "Export & settings", milestone: "M8" },
];

const HASH: Record<PageId, string> = { dashboard: "#/", projects: "#/projects", pipeline: "#/pipeline", skills: "#/skills", claude: "#/claude", activity: "#/activity", references: "#/references" };

function pageFromHash(): PageId {
  return (Object.keys(HASH) as PageId[]).find((p) => HASH[p] === window.location.hash) ?? "dashboard";
}

export function App() {
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [page, setPage] = useState<PageId>(pageFromHash);

  useEffect(() => {
    setToken(captureToken());
    setPage(pageFromHash());
    setReady(true);
    const onHash = () => setPage(pageFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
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
          {!ready ? null : !token ? <MissingToken /> : page === "skills" ? <Skills /> : page === "claude" ? <Claude /> : page === "activity" ? <Activity /> : page === "references" ? <References /> : page === "projects" ? <Projects /> : page === "pipeline" ? <Pipeline /> : <Dashboard />}
        </main>
      </div>
      <div className="drawer-side">
        <label htmlFor="nav-drawer" aria-label="Close navigation" className="drawer-overlay" />
        <aside className="menu bg-base-100 min-h-full w-64 p-4 border-r border-base-300">
          <div className="px-2 pb-4 text-lg font-bold">Software Factory</div>
          <ul className="space-y-1">
            {NAV.map((item) => {
              if (!item.page) {
                return (
                  <li key={item.label} className="menu-disabled">
                    <span>
                      {item.label}
                      <span className="badge badge-ghost badge-sm ml-auto">{item.milestone}</span>
                    </span>
                  </li>
                );
              }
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
    </div>
  );
}

function MissingToken() {
  return (
    <div role="alert" className="alert alert-warning">
      <div>
        <h1 className="font-bold">No API token</h1>
        <p className="text-sm">
          Open the full URL that <code>factory serve</code> printed. It ends with <code>#token=...</code>, and that token
          is how this page proves it may talk to the server.
        </p>
      </div>
    </div>
  );
}
