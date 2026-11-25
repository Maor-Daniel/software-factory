import type { GateReadiness, Project } from "@factory/core";
import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { ProjectDialog } from "./ProjectDialog";
import { errorMessage } from "./skills-ui";

interface ProjectsResponse {
  projects: Project[];
  unmapped: string[];
  checkouts: Record<string, string>;
}

const CHECK_LABEL = {
  "origin-absolute": "Origin remote",
  "default-branch-on-origin": "Default branch on origin",
  "trusted-config": "Trusted config",
  "committer-identity": "Git identity",
  "push-credentials": "Push credentials",
  "gate-installed": "no-mistakes set up",
} as const;

const CHECK_CLASS = { pass: "badge-soft badge-success", warn: "badge-soft badge-warning", fail: "badge-soft badge-error" } as const;

export function Projects() {
  const [data, setData] = useState<ProjectsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gate, setGate] = useState<Record<string, GateReadiness | "loading" | { error: string }>>({});
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<ProjectsResponse>("/api/projects"));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function check(name: string) {
    setGate((g) => ({ ...g, [name]: "loading" }));
    try {
      const result = await api<GateReadiness>(`/api/projects/${encodeURIComponent(name)}/gate`);
      setGate((g) => ({ ...g, [name]: result }));
    } catch (err) {
      setGate((g) => ({ ...g, [name]: { error: errorMessage(err) } }));
    }
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Projects</h1>
          <p className="text-sm opacity-70">Repositories the factory can build in.</p>
        </div>
        <button type="button" className="btn btn-sm btn-primary" onClick={() => setAdding(true)}>
          Add project
        </button>
      </header>

      {added ? (
        <div role="status" className="alert alert-success alert-soft text-sm">
          Added {added}. Check that it is ready for the gate below, then create an item for it on the Pipeline page.
        </div>
      ) : null}

      {error ? (
        <div role="alert" className="alert alert-error">
          {error}
        </div>
      ) : null}
      {!data && !error ? <div className="py-10 text-center text-sm opacity-60">Loading projects...</div> : null}
      {data && data.projects.length === 0 ? (
        <div className="space-y-3 rounded-box bg-base-100 p-10 text-center shadow">
          <p className="font-medium">No projects yet</p>
          <p className="text-sm opacity-70">Add a git checkout that is on this machine, and the factory can build in it.</p>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setAdding(true)}>
            Add project
          </button>
        </div>
      ) : null}

      <div className="space-y-4">
        {data?.projects.map((p) => {
          const checkout = data.checkouts[p.name];
          const g = gate[p.name];
          return (
            <section key={p.name} className="card bg-base-100 shadow">
              <div className="card-body gap-3 p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="truncate text-lg font-semibold">{p.name}</h2>
                    <div className="break-all text-xs opacity-70">{p.remote}</div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="badge badge-ghost">{p.delivery_mode}</span>
                    <span className="badge badge-ghost">{p.default_branch}</span>
                  </div>
                </div>
                <div className="text-xs opacity-70">
                  {checkout ? (
                    <>
                      Checkout: <code className="break-all">{checkout}</code>
                    </>
                  ) : (
                    "No checkout of this project on this machine."
                  )}
                </div>

                {checkout ? (
                  <div>
                    <button type="button" className="btn btn-sm" disabled={g === "loading"} onClick={() => void check(p.name)}>
                      {g === "loading" ? <span className="loading loading-spinner loading-xs" /> : null}
                      Check gate readiness
                    </button>
                    <span className="ml-3 text-xs opacity-60">Contacts the remote.</span>
                  </div>
                ) : null}

                {g && g !== "loading" && "error" in g ? (
                  <div role="alert" className="alert alert-error text-sm">
                    {g.error}
                  </div>
                ) : null}
                {g && g !== "loading" && "checks" in g ? (
                  <div className="space-y-2">
                    <div className={`text-sm font-medium ${g.ready ? "text-success" : "text-error"}`}>
                      {g.ready ? "Ready for the no-mistakes gate" : "Not ready for the no-mistakes gate"}
                    </div>
                    <ul className="divide-y divide-base-200">
                      {g.checks.map((c) => (
                        <li key={c.id} className="flex flex-wrap items-start gap-3 py-2 text-sm">
                          <span className={`badge ${CHECK_CLASS[c.status]} w-14 justify-center`}>{c.status}</span>
                          <span className="w-44 font-medium">{CHECK_LABEL[c.id]}</span>
                          <span className="min-w-0 flex-1 opacity-80">{c.detail}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            </section>
          );
        })}
      </div>

      {adding ? (
        <ProjectDialog
          onClose={() => setAdding(false)}
          onAdded={(project) => {
            setAdded(project.name);
            void load();
          }}
        />
      ) : null}
    </div>
  );
}
