import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { FactoryHome } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const sh = promisify(execFile);
const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);

let base: string;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "sf-folders-api-")));
  const home = await FactoryHome.init(path.join(base, "home"));
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null });
});
afterEach(async () => {
  await chmod(path.join(base, "locked"), 0o755).catch(() => undefined);
  await rm(base, { recursive: true, force: true });
});

async function call(url: string, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) {
  const res = await app.request(url, { headers: { host: HOST, ...headers } });
  return { status: res.status, json: (await res.json()) as any };
}
const folders = (p: string, extra = "") => call(`/api/folders?path=${encodeURIComponent(p)}${extra}`);

describe("GET /api/folders", () => {
  it("lists the folders of a folder and marks the git checkouts", async () => {
    await mkdir(path.join(base, "web"));
    await mkdir(path.join(base, "api"));
    await sh("git", ["-C", path.join(base, "api"), "init", "--quiet", "-b", "main"]);
    await writeFile(path.join(base, "notes.txt"), "x");
    const res = await folders(base);
    expect(res.status).toBe(200);
    expect(res.json.path).toBe(base);
    expect(res.json.parent).toBe(path.dirname(base));
    // The factory's own home folder is in there too.
    expect(res.json.folders).toEqual([
      { name: "api", git: true, link: false },
      { name: "home", git: false, link: false },
      { name: "web", git: false, link: false },
    ]);
    expect(res.json.hiddenCount).toBe(0);
    expect(res.json.truncated).toBe(false);
    expect(res.json.git).toBe(false);
    expect(res.json.repo).toBeNull();
  });

  it("says which checkout holds the folder that was asked about", async () => {
    await mkdir(path.join(base, "api", "src"), { recursive: true });
    await sh("git", ["-C", path.join(base, "api"), "init", "--quiet", "-b", "main"]);
    const root = await folders(path.join(base, "api"));
    expect(root.json).toMatchObject({ git: true, repo: path.join(base, "api") });
    const inner = await folders(path.join(base, "api", "src"));
    expect(inner.json).toMatchObject({ git: false, repo: path.join(base, "api") });
  });

  it("starts at the home folder when no path is given, and says where home is", async () => {
    const before = process.env.HOME;
    process.env.HOME = base;
    try {
      await mkdir(path.join(base, "code"));
      for (const url of ["/api/folders", "/api/folders?path=", "/api/folders?path=%20%20"]) {
        const res = await call(url);
        expect(res.status, url).toBe(200);
        expect(res.json.path, url).toBe(base);
        expect(res.json.home, url).toBe(base);
      }
      const tilde = await folders("~/code");
      expect(tilde.json.path).toBe(path.join(base, "code"));
      expect((await folders("~")).json.path).toBe(base);
    } finally {
      process.env.HOME = before;
    }
  });

  it("does not look inside Documents, Desktop and Downloads of the home folder on a Mac, which would make the system ask the person for permission", async () => {
    const before = process.env.HOME;
    process.env.HOME = base;
    try {
      for (const n of ["Documents", "Desktop", "Downloads", "code"]) {
        await mkdir(path.join(base, n));
        await writeFile(path.join(base, n, ".git"), "gitdir: x");
      }
      const res = await folders(base);
      const gits = Object.fromEntries(res.json.folders.map((f: { name: string; git: boolean }) => [f.name, f.git]));
      // Everywhere else these are folders like any other.
      const asked = process.platform !== "darwin";
      expect(gits).toMatchObject({ Documents: asked, Desktop: asked, Downloads: asked, code: true });
    } finally {
      process.env.HOME = before;
    }
  });

  it("shows folders that start with a dot only when asked for them with hidden=1", async () => {
    await mkdir(path.join(base, ".config"));
    await mkdir(path.join(base, "src"));
    const plain = await folders(base);
    expect(plain.json.folders.map((f: { name: string }) => f.name)).not.toContain(".config");
    expect(plain.json.hiddenCount).toBe(1);
    const shown = await folders(base, "&hidden=1");
    expect(shown.json.folders.map((f: { name: string }) => f.name)).toContain(".config");
    expect(shown.json.hiddenCount).toBe(0);
    expect((await folders(base, "&hidden=0")).json.hiddenCount).toBe(1);
  });

  it("says what is wrong, in words, with the right status", async () => {
    await writeFile(path.join(base, "file.txt"), "x");
    expect(await folders(path.join(base, "nope"))).toMatchObject({ status: 404, json: { code: "folder-not-found" } });
    expect(await folders(path.join(base, "file.txt"))).toMatchObject({ status: 404, json: { code: "folder-not-found" } });
    const relative = await folders("code/app");
    expect(relative.status).toBe(400);
    expect(relative.json.error).toContain("full path of the folder");
    if (process.getuid?.() !== 0) {
      await mkdir(path.join(base, "locked"));
      await chmod(path.join(base, "locked"), 0o000);
      expect(await folders(path.join(base, "locked"))).toMatchObject({ status: 403, json: { code: "folder-unreadable" } });
    }
  });

  it("refuses a query it does not know, a value it does not know and a path that is far too long", async () => {
    for (const url of [`/api/folders?path=${encodeURIComponent(base)}&extra=1`, `/api/folders?path=${encodeURIComponent(base)}&hidden=yes`, `/api/folders?path=${"a".repeat(5000)}`]) {
      const res = await call(url);
      expect(res.status, url.slice(0, 60)).toBe(400);
      expect(res.json.error, url.slice(0, 60)).toBe("invalid request body");
    }
  });

  it("needs the token, and is turned away from another host", async () => {
    expect((await call(`/api/folders?path=${encodeURIComponent(base)}`, {})).status).toBe(401);
    expect((await call(`/api/folders?path=${encodeURIComponent(base)}`, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await call(`/api/folders?path=${encodeURIComponent(base)}`, { host: "evil.example", authorization: `Bearer ${TOKEN}` })).status).toBe(403);
  });
});
