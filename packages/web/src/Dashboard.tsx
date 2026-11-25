import type { CheckResult } from "@factory/core";
import { useEffect, useState } from "react";
import { ApiError, api, subscribe } from "./api";
import type { SseMessage } from "./sse";

interface Health {
  ok: boolean;
  version: string;
  factory_id: string;
  schema_version: number;
}

interface Projects {
  projects: { name: string }[];
  unmapped: string[];
}

const BADGE = { pass: "badge-success", warn: "badge-warning", fail: "badge-error" } as const;

export function Dashboard() {
  const [health, setHealth] = useState<Health | null>(null);
  const [doctor, setDoctor] = useState<CheckResult[] | null>(null);
  const [projects, setProjects] = useState<Projects | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [events, setEvents] = useState<(SseMessage & { at: string })[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all([
      api<Health>("/api/health", signal),
      api<CheckResult[]>("/api/doctor", signal),
      api<Projects>("/api/projects", signal),
    ])
      .then(([h, d, p]) => {
        setHealth(h);
        setDoctor(d);
        setProjects(p);
      })
      .catch((err: unknown) => {
        if (signal.aborted) return;
        setError(
          err instanceof ApiError && err.status === 401
            ? "The server rejected the token. Open the URL printed by `factory serve` again."
            : String(err instanceof Error ? err.message : err),
        );
      });
    subscribe(
      (m) => {
        if (m.event === "ping") return;
        setEvents((prev) => [{ ...m, at: new Date().toLocaleTimeString() }, ...prev].slice(0, 20));
      },
      setConnected,
      signal,
    );
    return () => controller.abort();
  }, []);

  if (error) {
    return (
      <div role="alert" className="alert alert-error">
        {error}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-bold">Dashboard</h1>
        <p className="text-sm opacity-70">
          {health ? `Factory ${health.factory_id.slice(0, 8)} · schema v${health.schema_version}` : "Connecting…"}
        </p>
      </header>

      <div className="stats stats-vertical sm:stats-horizontal bg-base-100 shadow w-full">
        <div className="stat">
          <div className="stat-title">Projects</div>
          <div className="stat-value">{projects?.projects.length ?? "-"}</div>
          <div className="stat-desc">
            {projects && projects.unmapped.length > 0
              ? `${projects.unmapped.length} need a local checkout`
              : "registered repos"}
          </div>
        </div>
        <div className="stat">
          <div className="stat-title">Live updates</div>
          <div className="stat-value text-lg">
            <span className={`status ${connected ? "status-success" : "status-error"} mr-2`} />
            {connected ? "Connected" : "Reconnecting"}
          </div>
          <div className="stat-desc">server-sent events</div>
        </div>
      </div>

      <section className="card bg-base-100 shadow">
        <div className="card-body">
          <h2 className="card-title">This machine</h2>
          <p className="text-sm opacity-70">What the factory needs to run missions and gates. Warnings are optional until you use that part.</p>
          <ul className="divide-y divide-base-200">
            {(doctor ?? []).map((r) => (
              <li key={r.id} className="flex items-center gap-3 py-2">
                <span className={`badge badge-soft ${BADGE[r.status]} w-14 justify-center`}>{r.status}</span>
                <span className="w-28 font-mono text-sm">{r.id}</span>
                <span className="text-sm opacity-80">{r.detail}</span>
              </li>
            ))}
            {doctor === null ? <li className="py-2 text-sm opacity-60">Checking…</li> : null}
          </ul>
        </div>
      </section>

      <section className="card bg-base-100 shadow">
        <div className="card-body">
          <h2 className="card-title">Live events</h2>
          {events.length === 0 ? (
            <p className="text-sm opacity-60">Nothing yet. Mission and gate activity will appear here.</p>
          ) : (
            <ul className="space-y-1 font-mono text-xs">
              {events.map((e, i) => (
                <li key={`${e.at}-${i}`}>
                  <span className="opacity-60">{e.at}</span> <b>{e.event}</b> {e.data}
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}
