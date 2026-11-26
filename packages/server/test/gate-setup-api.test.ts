import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryError, FactoryHome, type GateSetUpResult, type Project, saveProject } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);

let base: string;
let home: FactoryHome;
let asked: Project[];
let answer: () => Promise<GateSetUpResult>;
let app: ReturnType<typeof createApp>;

const READY: GateSetUpResult = {
  installed: true,
  readiness: { ready: true, checks: [{ id: "gate-installed", status: "pass", detail: "The no-mistakes remote is set up in this checkout" }] },
  did: ["Started the factory's own no-mistakes daemon"],
  clone: "/factory/.local/fm-home/projects/acme-web",
};

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-gate-setup-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  asked = [];
  answer = async () => READY;
  app = createApp({
    home,
    token: TOKEN,
    allowedHosts: [HOST],
    supervisorStatus: () => null,
    gateSetup: {
      setUp: async (project) => {
        asked.push(project);
        return answer();
      },
    },
  });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function post(url: string, json?: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) {
  const res = await app.request(url, {
    method: "POST",
    headers: { host: HOST, ...headers, ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : typeof json === "string" ? json : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}
const setUp = (body: unknown = { acknowledge: true }, name = "acme-web") => post(`/api/projects/${name}/gate/setup`, body);

describe("POST /api/projects/:name/gate/setup", () => {
  it("sets the gate up for the project it names, and answers with what was done and how ready it is", async () => {
    const res = await setUp();
    expect(res.status).toBe(200);
    expect(res.json).toEqual(READY);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ name: "acme-web", remote: "git@github.com:acme/web.git", default_branch: "main", delivery_mode: "no-mistakes" });
  });

  it("does nothing for anything that is not a plain yes", async () => {
    for (const body of [{}, { acknowledge: false }, { acknowledge: "true" }, { acknowledge: 1 }, { acknowledge: true, force: true }, "not json", []]) {
      const res = await setUp(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error).toBe("invalid request body");
    }
    expect((await post("/api/projects/acme-web/gate/setup")).status).toBe(400);
    expect(asked).toEqual([]);
  });

  it("says a project it does not know is unknown, and asks nobody to set anything up", async () => {
    const res = await setUp({ acknowledge: true }, "nope");
    expect(res).toMatchObject({ status: 400, json: { code: "project-invalid", error: expect.stringContaining("Unknown project: nope") } });
    expect(asked).toEqual([]);
  });

  it("passes on what went wrong, with the status that says whose problem it is", async () => {
    const cases: [FactoryError, number][] = [
      [new FactoryError("gate-unavailable", "no-mistakes is not installed"), 503],
      [new FactoryError("gate-failed", "no-mistakes init failed: nope"), 502],
      [new FactoryError("mission-failed", "git clone failed: nope"), 502],
      [new FactoryError("project-invalid", "acme-web has no checkout on this machine"), 400],
    ];
    for (const [err, status] of cases) {
      answer = async () => {
        throw err;
      };
      const res = await setUp();
      expect(res.status, err.code).toBe(status);
      expect(res.json).toEqual({ error: err.message, code: err.code });
    }
  });

  it("hands back a gate that is not set up, with the checks that still fail, as an ordinary answer", async () => {
    answer = async () => ({
      installed: false,
      readiness: { ready: false, checks: [{ id: "committer-identity", status: "fail", detail: "git has no committer name and email" }] },
      did: ["Cloned your checkout into the factory's own folder"],
      clone: "/c",
    });
    const res = await setUp();
    expect(res.status).toBe(200);
    expect(res.json.installed).toBe(false);
    expect(res.json.readiness.checks[0].id).toBe("committer-identity");
  });

  it("needs the token, and is turned away from another host", async () => {
    expect((await post("/api/projects/acme-web/gate/setup", { acknowledge: true }, {})).status).toBe(401);
    expect((await post("/api/projects/acme-web/gate/setup", { acknowledge: true }, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post("/api/projects/acme-web/gate/setup", { acknowledge: true }, { host: "evil.example", authorization: `Bearer ${TOKEN}` })).status).toBe(403);
    expect(asked).toEqual([]);
  });

  it("is wired to a real setup when none is given, which refuses a project that does not use the gate before it touches any tool", async () => {
    await saveProject(home, { name: "direct", remote: "git@github.com:acme/direct.git", delivery_mode: "direct-pr" });
    const plain = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null });
    const res = await plain.request("/api/projects/direct/gate/setup", {
      method: "POST",
      headers: { host: HOST, authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ acknowledge: true }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "project-invalid", error: expect.stringContaining("direct-pr delivery mode") });
  });
});
