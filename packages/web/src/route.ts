/**
 * The address bar is the only router. A route is either a factory-wide page (`#/skills`) or a page inside a workspace
 * (`#/w/<project>/chat/<conversation>`). A workspace is one registered project.
 */

export const GLOBAL_PAGES = ["workspaces", "status", "chat", "projects", "pipeline", "skills", "claude", "activity", "workspace", "changes", "references", "settings"] as const;
export type GlobalPage = (typeof GLOBAL_PAGES)[number];

export const WORKSPACE_PAGES = ["overview", "chat", "pipeline", "programs", "presentations"] as const;
export type WorkspacePage = (typeof WORKSPACE_PAGES)[number];

export type Route = { scope: "global"; page: GlobalPage } | { scope: "workspace"; project: string; page: WorkspacePage; id: string | null } | { scope: "unknown" };

/** Where a factory-wide page lives. The entry screen (all workspaces) is the plain address. */
const GLOBAL_HASH: Record<GlobalPage, string> = {
  workspaces: "#/",
  status: "#/status",
  chat: "#/chat",
  projects: "#/projects",
  pipeline: "#/pipeline",
  skills: "#/skills",
  claude: "#/claude",
  activity: "#/activity",
  workspace: "#/workspace",
  changes: "#/changes",
  references: "#/references",
  settings: "#/settings",
};

/** Addresses that older versions used, mapped to where the same thing lives now. */
const REDIRECTS: Record<string, string> = { "#/dashboard": "#/status" };

/** The address to use instead of this one, or null when it is already current. */
export function redirectFor(hash: string): string | null {
  return REDIRECTS[hash.replace(/\/+$/, "")] ?? null;
}

function decode(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, "").split(/[?]/)[0] ?? "";
  const parts = path.split("/").filter((p) => p !== "");
  if (parts.length === 0) return { scope: "global", page: "workspaces" };
  if (parts[0] === "w") {
    const project = parts[1] === undefined ? null : decode(parts[1]);
    if (!project) return { scope: "unknown" };
    const page = parts[2] ?? "overview";
    if (!(WORKSPACE_PAGES as readonly string[]).includes(page)) return { scope: "unknown" };
    const id = parts[3] === undefined ? null : decode(parts[3]);
    if (parts.length > 4 || (parts[3] !== undefined && (id === null || (page !== "chat" && page !== "presentations" && page !== "programs")))) return { scope: "unknown" };
    return { scope: "workspace", project, page: page as WorkspacePage, id };
  }
  const found = GLOBAL_PAGES.find((p) => p !== "workspaces" && parts.length === 1 && GLOBAL_HASH[p] === `#/${parts[0]}`);
  return found ? { scope: "global", page: found } : { scope: "unknown" };
}

export function globalHref(page: GlobalPage): string {
  return GLOBAL_HASH[page];
}

export function workspaceHref(project: string, page: WorkspacePage = "overview", id?: string | null): string {
  const base = `#/w/${encodeURIComponent(project)}`;
  if (page === "overview") return base;
  return id ? `${base}/${page}/${encodeURIComponent(id)}` : `${base}/${page}`;
}
