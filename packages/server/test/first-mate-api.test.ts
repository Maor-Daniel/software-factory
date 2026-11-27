import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryError, FactoryHome, type FirstMateService, type FirstMateView } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);

const VIEW: FirstMateView = { supervision: "first-mate", state: "running", dialog: null, problem: null, messages: [], questions: [], blockers: [] };

/** A first mate service that records what the routes ask of it. */
function fakeService() {
  const calls: unknown[][] = [];
  const service = {
    view: async () => (calls.push(["view"]), VIEW),
    send: async (text: string) => {
      calls.push(["send", text]);
      return { id: "n1", at: "2026-11-27T10:00:00.000Z", text, state: "waiting", reply: null };
    },
    enable: async (acknowledge: boolean) => {
      calls.push(["enable", acknowledge]);
      return VIEW;
    },
    disable: async () => (calls.push(["disable"]), { ...VIEW, supervision: "factory" as const, state: "off" as const }),
    answerScreen: async (dialog: string, option: string) => {
      calls.push(["answerScreen", dialog, option]);
      if (dialog === "stale") throw new FactoryError("pipeline-invalid", "The first mate's screen has changed. Look at it again before you choose");
    },
  };
  return { calls, service: service as unknown as FirstMateService };
}

let base: string;
let home: FactoryHome;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-first-mate-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function call(app: ReturnType<typeof createApp>, method: string, url: string, json?: unknown, authed = true) {
  const res = await app.request(url, {
    method,
    headers: { host: HOST, ...(authed ? { authorization: `Bearer ${TOKEN}` } : {}), ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}

const withService = () => {
  const fake = fakeService();
  return { ...fake, app: createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, firstMate: fake.service }) };
};

describe("first mate API", () => {
  it("needs the token on every route", async () => {
    const { app } = withService();
    for (const [method, url] of [
      ["GET", "/api/first-mate"],
      ["POST", "/api/first-mate/messages"],
      ["POST", "/api/first-mate/enable"],
      ["POST", "/api/first-mate/disable"],
      ["POST", "/api/first-mate/screen/answer"],
    ] as const) {
      expect((await call(app, method, url, method === "GET" ? undefined : {}, false)).status, `${method} ${url}`).toBe(401);
    }
  });

  it("is not available when nothing runs the missions, and says so", async () => {
    const app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null });
    const res = await call(app, "GET", "/api/first-mate");
    expect(res.status).toBe(503);
    expect(res.json.code).toBe("missions-unavailable");
  });

  it("shows how things stand", async () => {
    const { app, calls } = withService();
    const res = await call(app, "GET", "/api/first-mate");
    expect(res.status).toBe(200);
    expect(res.json).toEqual(VIEW);
    expect(calls).toEqual([["view"]]);
  });

  it("takes a message, and refuses an empty one, a very long one, or one with anything else in the request", async () => {
    const { app, calls } = withService();
    const ok = await call(app, "POST", "/api/first-mate/messages", { text: "The plan is saved." });
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({ id: "n1", text: "The plan is saved.", state: "waiting" });
    for (const bad of [{}, { text: "" }, { text: "x".repeat(2001) }, { text: 5 }, { text: "ok", extra: 1 }]) {
      expect((await call(app, "POST", "/api/first-mate/messages", bad)).status, JSON.stringify(bad).slice(0, 40)).toBe(400);
    }
    expect((await call(app, "POST", "/api/first-mate/messages", { text: "x".repeat(2000) })).status).toBe(201);
    expect(calls.filter((c) => c[0] === "send")).toHaveLength(2);
  });

  it("turns the first mate on only for an explicit yes, and turns it off without asking", async () => {
    const { app, calls } = withService();
    for (const bad of [{}, { acknowledge: false }, { acknowledge: "yes" }, { acknowledge: 1 }, { acknowledge: true, extra: 1 }]) {
      expect((await call(app, "POST", "/api/first-mate/enable", bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(calls).toEqual([]);
    expect((await call(app, "POST", "/api/first-mate/enable", { acknowledge: true })).json.supervision).toBe("first-mate");
    expect(calls).toEqual([["enable", true]]);
    expect((await call(app, "POST", "/api/first-mate/disable")).json).toMatchObject({ supervision: "factory", state: "off" });
  });

  it("passes a choice on its dialog to the first mate, and answers a stale screen with a plain refusal", async () => {
    const { app, calls } = withService();
    expect((await call(app, "POST", "/api/first-mate/screen/answer", { dialog: "abc123abc123", option: "Yes, I trust this folder" })).json).toEqual({ ok: true });
    expect(calls.at(-1)).toEqual(["answerScreen", "abc123abc123", "Yes, I trust this folder"]);
    const stale = await call(app, "POST", "/api/first-mate/screen/answer", { dialog: "stale", option: "Yes" });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toContain("screen has changed");
    for (const bad of [{}, { dialog: "", option: "x" }, { dialog: "x".repeat(65), option: "x" }, { dialog: "d", option: "x".repeat(301) }, { dialog: "d", option: "x", extra: 1 }]) {
      expect((await call(app, "POST", "/api/first-mate/screen/answer", bad)).status, JSON.stringify(bad).slice(0, 40)).toBe(400);
    }
  });

  it("refuses a request that does not come from the factory's own address", async () => {
    const { app } = withService();
    const res = await app.request("/api/first-mate", { headers: { host: "evil.example", authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(403);
  });
});
