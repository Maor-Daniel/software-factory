import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryError, FactoryHome, type OrganizerApi } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const YES = { acknowledge: true };

let base: string;
let home: FactoryHome;
let calls: { method: string; args: unknown[] }[];
let fail: Error | null;

const PREVIEW = { folder: "/f", moves: [], counts: {}, skipped: [], skippedCount: 0, warnings: [], tooMany: false, limit: 5000, blocked: null, fingerprint: "abc", recordFolder: ".factory-organize" };

function fake(): OrganizerApi {
  const record = <T>(method: string, result: T) => async (...args: unknown[]): Promise<T> => {
    calls.push({ method, args });
    if (fail) throw fail;
    return result;
  };
  return {
    preview: record("preview", PREVIEW) as OrganizerApi["preview"],
    apply: record("apply", { id: "1", folder: "/f", total: 0, moved: 0, failure: null, counts: {} }) as OrganizerApi["apply"],
    history: record("history", []) as OrganizerApi["history"],
    undo: record("undo", { id: "1", restored: 0, skipped: [] }) as OrganizerApi["undo"],
  };
}

const appWith = (organizer?: OrganizerApi) => createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, ...(organizer ? { organizer } : {}) });

async function call(app: ReturnType<typeof createApp>, method: string, url: string, json?: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) {
  const res = await app.request(url, {
    method,
    headers: { host: HOST, ...headers, ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : typeof json === "string" ? json : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "sf-organize-api-")));
  home = await FactoryHome.init(path.join(base, "home"));
  calls = [];
  fail = null;
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("organize routes", () => {
  it("previews the folder it names", async () => {
    const app = appWith(fake());
    expect(await call(app, "GET", `/api/organize/preview?path=${encodeURIComponent("/Users/me/x")}`)).toEqual({ status: 200, json: PREVIEW });
    expect(calls).toEqual([{ method: "preview", args: ["/Users/me/x"] }]);
  });

  it("refuses a path that is not full, a missing path and an extra query", async () => {
    const app = appWith(fake());
    expect((await call(app, "GET", "/api/organize/preview?path=rel/dir")).json.error).toContain("full path of the folder");
    for (const url of ["/api/organize/preview", "/api/organize/preview?path=", `/api/organize/preview?path=${encodeURIComponent("/x")}&x=1`, `/api/organize/history?path=${"a".repeat(5000)}`]) {
      expect((await call(app, "GET", url)).status, url).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it("moves only on a plain acknowledge, and passes the fingerprint on", async () => {
    const app = appWith(fake());
    for (const body of [{ path: "/x" }, { path: "/x", acknowledge: false }, { path: "/x", acknowledge: "true" }, { acknowledge: true }, { path: "/x", acknowledge: true, force: true }, "nope", []]) {
      expect((await call(app, "POST", "/api/organize", body)).status, JSON.stringify(body)).toBe(400);
      expect((await call(app, "POST", "/api/organize/undo", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toEqual([]);
    expect((await call(app, "POST", "/api/organize", { path: "/x", fingerprint: "abc", ...YES })).status).toBe(201);
    expect((await call(app, "POST", "/api/organize/undo", { path: "/x", id: "7", ...YES })).status).toBe(200);
    expect(calls).toEqual([
      { method: "apply", args: ["/x", { fingerprint: "abc" }] },
      { method: "undo", args: ["/x", "7"] },
    ]);
  });

  it("answers with the status that says whose problem it is", async () => {
    const app = appWith(fake());
    const cases: [FactoryError, number][] = [
      [new FactoryError("organize-refused", "This is your home folder"), 409],
      [new FactoryError("organize-failed", "x"), 502],
      [new FactoryError("folder-not-found", "Not a folder: /x"), 404],
      [new FactoryError("folder-unreadable", "private"), 403],
    ];
    for (const [err, status] of cases) {
      fail = err;
      const res = await call(app, "POST", "/api/organize", { path: "/x", ...YES });
      expect(res.status).toBe(status);
      expect(res.json).toEqual({ error: err.message, code: err.code });
    }
  });

  it("needs the token and an allowed host", async () => {
    const app = appWith(fake());
    for (const [method, url, body] of [
      ["GET", "/api/organize/preview?path=/x"],
      ["POST", "/api/organize", { path: "/x", ...YES }],
      ["GET", "/api/organize/history?path=/x"],
      ["POST", "/api/organize/undo", { path: "/x", ...YES }],
    ] as const) {
      expect((await call(app, method, url, body, { authorization: "Bearer wrong" })).status, url).toBe(401);
      expect((await call(app, method, url, body, { host: "evil.example", authorization: `Bearer ${TOKEN}` })).status, url).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  it("organizes a real folder, and undoes it", async () => {
    const target = path.join(base, "target");
    await mkdir(target);
    await writeFile(path.join(target, "deck.pptx"), "d");
    await writeFile(path.join(target, "a.pdf"), "a");
    const app = appWith();
    const q = encodeURIComponent(target);
    const preview = (await call(app, "GET", `/api/organize/preview?path=${q}`)).json;
    expect(preview.counts).toEqual({ Presentations: 1, Documents: 1 });
    const done = await call(app, "POST", "/api/organize", { path: target, fingerprint: preview.fingerprint, ...YES });
    expect(done.status).toBe(201);
    expect(done.json).toMatchObject({ moved: 2, failure: null });
    expect(await readFile(path.join(target, "Presentations", "deck.pptx"), "utf8")).toBe("d");
    const history = await call(app, "GET", `/api/organize/history?path=${q}`);
    expect(history.json.runs).toHaveLength(1);
    expect((await call(app, "POST", "/api/organize/undo", { path: target, ...YES })).json.restored).toBe(2);
    expect(await readFile(path.join(target, "deck.pptx"), "utf8")).toBe("d");
  });

  it("refuses a folder that changed since the preview", async () => {
    const target = path.join(base, "target");
    await mkdir(target);
    await writeFile(path.join(target, "a.pdf"), "a");
    const app = appWith();
    const stale = await call(app, "POST", "/api/organize", { path: target, fingerprint: "old", ...YES });
    expect(stale.status).toBe(409);
  });
});
