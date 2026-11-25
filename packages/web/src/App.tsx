import { useEffect, useState } from "react";
import { captureToken } from "./api";
import { Dashboard } from "./Dashboard";
import { Skills } from "./Skills";

type PageId = "dashboard" | "skills";

interface NavItem {
  label: string;
  page?: PageId;
  /** Milestone that delivers the screen; items without a screen yet are shown but disabled. */
  milestone?: string;
}

const NAV: NavItem[] = [
  { label: "Dashboard", page: "dashboard" },
  { label: "Projects", milestone: "M3" },
  { label: "Pipeline", milestone: "M3" },
  { label: "Skills", page: "skills" },
  { label: "Activity", milestone: "M5" },
  { label: "References", milestone: "M6" },
  { label: "Export & settings", milestone: "M7" },
];

function pageFromHash(): PageId {
  return window.location.hash === "#/skills" ? "skills" : "dashboard";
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
          {!ready ? null : !token ? <MissingToken /> : page === "skills" ? <Skills /> : <Dashboard />}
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
              const href = item.page === "skills" ? "#/skills" : "#/";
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
