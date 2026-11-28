import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as tar from "tar";
import { FactoryHome, createUrlReference, saveProject, updateMissionsSettings } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);

let base: string;
let home: FactoryHome;
let bin: string;
/** Where downloads are made in these tests. It is theirs alone, so nothing else that runs at the same time can add to it or take from it. */
let downloads: string;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-system-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  bin = path.join(base, "bin");
  await mkdir(bin);
  downloads = path.join(base, "downloads");
  await mkdir(downloads);
  for (const [name, line] of [["git", "git version 2.54.0"], ["no-mistakes", "no-mistakes version v1.111.0 (unknown) unknown"]]) {
    await writeFile(path.join(bin, name as string), `#!/bin/sh\nprintf '%s\\n' '${line}'\n`);
    await chmod(path.join(bin, name as string), 0o755);
  }
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, version: "9.9.9", tools: { env: { PATH: bin } }, downloadDir: downloads });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function call(method: string, url: string, json?: unknown) {
  const res = await app.request(url, {
    method,
    headers: { host: HOST, authorization: `Bearer ${TOKEN}`, ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any, res };
}

describe("settings", () => {
  it("shows the port, the mission safety switches, where the home is and the version", async () => {
    const { status, json } = await call("GET", "/api/settings");
    expect(status).toBe(200);
    expect(json).toEqual({
      port: 4400,
      missions: { harness: "claude", real_workers_confirmed: false, permission_mode: "auto", supervision: "factory" },
      search: { sources: ["projects", "items", "references", "workspace", "skills"], sort: "relevance", limit: 20, include_bodies: true },
      home: home.root,
      version: "9.9.9",
    });
  });

  it("changes the port, and goes back to the safer mission settings", async () => {
    await updateMissionsSettings(home, { real_workers_confirmed: true, permission_mode: "skip-permissions" });
    const res = await call("PUT", "/api/settings", { port: 4600, missions: { permission_mode: "auto", real_workers_confirmed: false, supervision: "factory" } });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ port: 4600, missions: { real_workers_confirmed: false, permission_mode: "auto" } });
    expect((await call("GET", "/api/settings")).json.port).toBe(4600);
  });

  it("will not turn real workers on, skip permission prompts, or set the harness, however it is asked", async () => {
    for (const body of [
      { missions: { real_workers_confirmed: true } },
      { missions: { permission_mode: "skip-permissions" } },
      { missions: { harness: "rm -rf /" } },
      { harness: "anything" },
      { missions: { real_workers_confirmed: "yes" } },
      { missions: { supervision: "first-mate" } },
      { missions: { supervision: "anything" } },
      { agents: ["codex"] },
    ]) {
      const res = await call("PUT", "/api/settings", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const after = (await call("GET", "/api/settings")).json;
    expect(after.missions).toEqual({ harness: "claude", real_workers_confirmed: false, permission_mode: "auto", supervision: "factory" });
  });

  it("refuses a port that is out of range or not a number", async () => {
    for (const port of [80, 70000, 4400.5, "4400", null]) expect((await call("PUT", "/api/settings", { port })).status, String(port)).toBe(400);
    expect((await call("GET", "/api/settings")).json.port).toBe(4400);
  });
});

describe("tool versions", () => {
  it("shows what is installed against what is pinned, and pins what is in use", async () => {
    const before = (await call("GET", "/api/tools")).json.rows as { name: string; pinned: string | null; now: string | null; state: string }[];
    expect(before.find((r) => r.name === "no-mistakes")).toEqual({ name: "no-mistakes", pinned: null, now: "1.111.0", state: "not-pinned" });
    expect(before.find((r) => r.name === "gh")).toEqual({ name: "gh", pinned: null, now: null, state: "absent" });

    const pinned = (await call("POST", "/api/tools/pin")).json.rows as typeof before;
    expect(pinned.find((r) => r.name === "no-mistakes")?.state).toBe("same");
    expect(home.manifest.tools).toEqual({ node: process.versions.node, git: "2.54.0", "no-mistakes": "1.111.0" });
  });
});

describe("export", () => {
  it("previews what the bundle holds, what stays behind and that the secret scan is clean", async () => {
    await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
    await createUrlReference(home, { url: "https://example.com/", title: "Example" });
    const { status, json } = await call("GET", "/api/export/preview");
    expect(status).toBe(200);
    expect(json.parts.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(["config", "factory.json", "projects", "references"]));
    expect(json.left_out).toEqual([".cache", ".secret", ".local"]);
    expect(json.findings).toEqual([]);
    expect(json.files).toBeGreaterThan(3);
  });

  it("downloads a bundle that is a real export, and leaves nothing behind in the temp folder", async () => {
    await createUrlReference(home, { url: "https://example.com/", title: "Example" });
    const res = await app.request("/api/export/bundle", { headers: { host: HOST, authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/gzip");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="software-factory-\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d\.tar\.gz"$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(Number(res.headers.get("content-length"))).toBe(bytes.length);

    const out = path.join(base, "unpacked");
    await mkdir(out);
    const file = path.join(base, "got.tar.gz");
    await writeFile(file, bytes);
    await tar.x({ file, cwd: out });
    expect((await readdir(out)).sort()).toEqual(["home", "manifest.json"]);
    expect(JSON.parse(await (await import("node:fs/promises")).readFile(path.join(out, "manifest.json"), "utf8"))).toMatchObject({ format: "software-factory-export", factory_id: home.manifest.id });
    expect(await readdir(path.join(out, "home"))).not.toContain(".secret");

    // The temporary folder goes when the download has been read.
    for (let i = 0; i < 40 && (await readdir(downloads)).length > 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(await readdir(downloads)).toEqual([]);
  });

  it("refuses to hand out a bundle when the secret scan finds something, naming where and never what", async () => {
    const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    await writeFile(home.resolve("config", "notes.txt"), `fine\ndeploy with ${secret}\n`);

    const preview = await call("GET", "/api/export/preview");
    expect(preview.json.findings).toEqual([{ path: "config/notes.txt", line: 2, rule: "github-token" }]);

    const res = await call("GET", "/api/export/bundle");
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ code: "export-blocked", findings: [{ path: "config/notes.txt", line: 2, rule: "github-token" }] });
    expect(JSON.stringify(res.json)).not.toContain(secret);
    expect(await readdir(downloads)).toEqual([]);
  });

  it("makes the download in the folder it was given, so that a folder that is not there is an error and nothing is made elsewhere", async () => {
    const missing = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, downloadDir: path.join(base, "no-such-folder") });
    const res = await missing.request("/api/export/bundle", { headers: { host: HOST, authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(500);
    expect(await readdir(downloads)).toEqual([]);
  });
});
