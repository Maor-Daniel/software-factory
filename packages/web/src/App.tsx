import { useEffect, useState } from "react";
import { Activity } from "./Activity";
import { Changes } from "./Changes";
import { Chat } from "./Chat";
import { UNAUTHORIZED_EVENT, api, captureToken } from "./api";
import { Claude } from "./Claude";
import { Dashboard } from "./Dashboard";
import { Dreamer } from "./Dreamer";
import { Pipeline } from "./Pipeline";
import { countNeedsYou, onItemEvents, titleWithCount } from "./pipeline-ui";
import { Projects } from "./Projects";
import { References } from "./References";
import { Search } from "./Search";
import { Settings } from "./Settings";
import { Skills } from "./Skills";
import { type GlobalPage, type Route, type WorkspacePage, globalHref, parseRoute, redirectFor, workspaceHref } from "./route";
import { Workspace } from "./Workspace";
import { Presentations } from "./Presentations";
import { RunningPanel, useRunning } from "./Running";
import { Files } from "./Files";
import { Features } from "./Features";
import { Programs } from "./Programs";
import { WorkspaceHeader, WorkspaceOverview, Workspaces } from "./Workspaces";

interface NavItem {
  label: string;
  page: GlobalPage;
}

/** Pages that are not about one project. A workspace is entered from the first item. */
const NAV: { heading: string | null; items: NavItem[] }[] = [
  { heading: null, items: [{ label: "Workspaces", page: "workspaces" }] },
  {
    heading: "Factory",
    items: [
      { label: "Chat", page: "chat" },
      { label: "Dreamer", page: "dreamer" },
      { label: "Pipeline (all projects)", page: "pipeline" },
      { label: "Skills", page: "skills" },
      { label: "References", page: "references" },
      { label: "Activity", page: "activity" },
      { label: "Working folders", page: "workspace" },
      { label: "Changes", page: "changes" },
    ],
  },
  {
    heading: "Setup",
    items: [
      { label: "Projects", page: "projects" },
      { label: "Claude account", page: "claude" },
      { label: "Status", page: "status" },
      { label: "Export & settings", page: "settings" },
    ],
  },
];

const WORKSPACE_NAV: { label: string; page: WorkspacePage }[] = [
  { label: "Overview", page: "overview" },
  { label: "Chat", page: "chat" },
  { label: "Files", page: "files" },
  { label: "Pipeline", page: "pipeline" },
  { label: "Programs", page: "programs" },
  { label: "Features", page: "features" },
  { label: "Presentations", page: "presentations" },
];

/** Every global page but Dreamer, which is told which dream the address names. */
const SCREENS: Record<Exclude<GlobalPage, "dreamer">, () => React.JSX.Element> = {
  workspaces: Workspaces,
  status: Dashboard,
  chat: Chat,
  projects: Projects,
  pipeline: Pipeline,
  skills: Skills,
  claude: Claude,
  activity: Activity,
  workspace: Workspace,
  changes: Changes,
  references: References,
  settings: Settings,
};

/** The current address, with old addresses sent to where their page lives now. */
function currentRoute(): Route {
  const moved = redirectFor(window.location.hash);
  if (moved) window.location.replace(moved);
  return parseRoute(moved ?? window.location.hash);
}

function Screen({ route }: { route: Route }) {
  if (route.scope === "global") {
    if (route.page === "dreamer") return <Dreamer id={route.id ?? null} />;
    const Page = SCREENS[route.page];
    return <Page />;
  }
  if (route.scope === "unknown") {
    return (
      <div role="alert" className="alert alert-warning">
        There is no page at this address. <a className="link" href="#/">Go to your workspaces</a>.
      </div>
    );
  }
  const { project, page, id } = route;
  return (
    <>
      <WorkspaceHeader project={project} current={page} />
      {page === "overview" ? <WorkspaceOverview project={project} /> : null}
      {page === "chat" ? <Chat key={project} workspace={project} conversationId={id} onNavigate={(next) => window.location.assign(workspaceHref(project, "chat", next))} /> : null}
      {page === "files" ? <Files key={project} project={project} /> : null}
      {page === "pipeline" ? <Pipeline key={project} workspace={project} /> : null}
      {page === "programs" ? <Programs key={project} project={project} programId={id} /> : null}
      {page === "features" ? <Features key={project} project={project} /> : null}
      {page === "presentations" ? <Presentations project={project} deckId={id} /> : null}
    </>
  );
}

export function App() {
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  // True when the server turned down the token this page had, as opposed to there never having been one.
  const [turnedDown, setTurnedDown] = useState(false);
  const [route, setRoute] = useState<Route>(currentRoute);
  const [searching, setSearching] = useState(false);
  // A change of address starts a factory-wide screen afresh, so a link to the page that is already open still opens what it names.
  const [visit, setVisit] = useState(0);
  const [needsYou, setNeedsYou] = useState(0);
  // Sessions that go on while their page is closed: counted in the nav, and listed with Stop.
  const { running, reload: reloadRunning } = useRunning(token !== null);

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
    setRoute(currentRoute());
    setReady(true);
    const onHash = () => {
      setRoute(currentRoute());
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
          {!ready ? null : !token ? <MissingToken turnedDown={turnedDown} /> : <Screen key={route.scope === "global" ? visit : "workspace"} route={route} />}
        </main>
      </div>
      <div className="drawer-side">
        <label htmlFor="nav-drawer" aria-label="Close navigation" className="drawer-overlay" />
        <aside className="menu bg-base-100 min-h-full w-64 p-4 border-r border-base-300">
          <div className="px-2 pb-4 text-lg font-bold">Software Factory</div>
          <button type="button" className="btn btn-sm btn-outline mb-3 w-full justify-between" onClick={() => setSearching(true)}>
            Search <kbd className="kbd kbd-sm">/</kbd>
          </button>
          <RunningPanel running={running} reload={reloadRunning} />
          {NAV.map((group) => (
            <div key={group.heading ?? "top"} className="mb-3">
              {group.heading ? <div className="px-2 pb-1 text-xs font-semibold uppercase tracking-wide opacity-50">{group.heading}</div> : null}
              <ul className="space-y-1">
                {group.items.map((item) => {
                  const here = route.scope === "global" && route.page === item.page;
                  const inside = item.page === "workspaces" && route.scope === "workspace";
                  return (
                    <li key={item.label}>
                      <a href={globalHref(item.page)} className={here ? "menu-active" : undefined} aria-current={here ? "page" : undefined}>
                        {item.label}
                        {(item.page === "chat" || item.page === "dreamer") && running.some((r) => r.kind === (item.page === "chat" ? "chat" : "dreamer")) ? (
                          <span className="loading loading-spinner loading-xs ml-auto text-primary" role="img" aria-label="Working" />
                        ) : null}
                        {item.page === "pipeline" && needsYou > 0 ? (
                          <span className="badge badge-sm badge-warning ml-auto" role="img" aria-label={`${needsYou} waiting for you`}>
                            {needsYou}
                          </span>
                        ) : null}
                      </a>
                      {inside ? (
                        <ul>
                          <li className="menu-title break-all">{route.project}</li>
                          {WORKSPACE_NAV.map((w) => (
                            <li key={w.page}>
                              <a href={workspaceHref(route.project, w.page)} className={route.page === w.page ? "menu-active" : undefined} aria-current={route.page === w.page ? "page" : undefined}>
                                {w.label}
                              </a>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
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
        <h1 className="font-bold">{turnedDown ? "The server did not accept this page's sign-in" : "This page is not signed in to the factory"}</h1>
        <p className="text-sm">
          {turnedDown ? "The sign-in was changed, or this address belongs to another factory. " : ""}
          This is the factory's own local sign-in, not a Claude or Anthropic API key. Workers and chats run on your Claude subscription.
        </p>
        <p className="text-sm">
          Run <code>factory open</code> in a terminal and it opens the factory in your browser, already signed in. Or open the full URL that{" "}
          <code>factory serve</code> printed. It ends with <code>#token=...</code>, and that token is how this page proves it may talk to the server.
          After that the plain address works in any tab. The browser keeps the sign-in per address, so <code>localhost</code> and{" "}
          <code>127.0.0.1</code> each need it once.
        </p>
      </div>
    </div>
  );
}
