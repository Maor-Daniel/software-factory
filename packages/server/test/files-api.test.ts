import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryChatService, ClaudeLoginReader, FactoryHome, setLocalPath, sha256 } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";
import { fakeClaude } from "../../core/test/fake-claude";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });

let base: string;
let root: string;
let app: ReturnType<typeof createApp>;
let chat: FactoryChatService;
let opened: { mode: string; abs: string }[];

beforeEach(async () => {
  opened = [];
  base = await mkdtemp(path.join(tmpdir(), "sf-files-api-"));
  const home = await FactoryHome.init(path.join(base, "home"));
  root = path.join(base, "proj");
  await mkdir(path.join(root, "docs"), { recursive: true });
  await writeFile(path.join(root, "README.md"), "# Hi\n");
  await writeFile(path.join(root, "docs", "a.txt"), "a");
  await writeFile(path.join(root, ".env"), "SECRET=1");
  await mkdir(path.join(base, "outside"));
  await writeFile(path.join(base, "outside", "x.txt"), "x");
  await symlink(path.join(base, "outside"), path.join(root, "link"));
  await setLocalPath(home, "proj", root);
  const fake = await fakeClaude(base);
  const login = new ClaudeLoginReader({ env: {}, cacheMs: 0, exec: async () => ({ code: 0, stdout: SIGNED_IN, stderr: "" }) });
  chat = new FactoryChatService({ home, login, bin: fake.bin, env: fake.env });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], claude: { configDir: path.join(base, "claude"), login }, chat, supervisorStatus: () => null, openFile: async (mode, abs) => void opened.push({ mode, abs }) });
});
afterEach(async () => {
  chat.stopAll();
  // A turn's last write can land while the folder is being removed: retry instead of failing on a half-empty folder.
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const headers = () => ({ host: HOST, authorization: `Bearer ${TOKEN}`, "content-type": "application/json" });
const get = (url: string) => app.request(url, { headers: headers() });
const call = (method: string, url: string, body?: unknown) => app.request(url, { method, headers: headers(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const q = (p: string) => encodeURIComponent(p);

describe("workspace files API", () => {
  it("needs the token", async () => {
    expect((await app.request("/api/files/proj/list", { headers: { host: HOST } })).status).toBe(401);
  });

  it("lists, reads and shows 404 for a project with no checkout", async () => {
    const list: any = await (await get("/api/files/proj/list")).json();
    expect(list.entries.map((e: { name: string }) => e.name)).toEqual(["docs", "link", "README.md"]);
    const file: any = await (await get(`/api/files/proj/file?path=${q("README.md")}`)).json();
    expect(file.file).toMatchObject({ kind: "markdown", text: "# Hi\n", hash: sha256("# Hi\n") });
    expect((await get("/api/files/other/list")).status).toBe(404);
  });

  it("refuses paths that leave the project, links that lead out, and secrets", async () => {
    expect((await get(`/api/files/proj/file?path=${q("../outside/x.txt")}`)).status).toBe(400);
    expect((await get(`/api/files/proj/file?path=${q("link/x.txt")}`)).status).toBe(400);
    expect((await get(`/api/files/proj/file?path=${q("/etc/passwd")}`)).status).toBe(400);
    expect((await get(`/api/files/proj/file?path=${q(".env")}`)).status).toBe(403);
    expect((await call("PUT", "/api/files/proj/file", { path: ".env", content: "x", expect_hash: null })).status).toBe(403);
    expect((await call("PUT", "/api/files/proj/file", { path: "link/new.txt", content: "x", expect_hash: null })).status).toBe(400);
  });

  it("saves with the hash it read, and answers 409 for a stale one", async () => {
    const created = await call("PUT", "/api/files/proj/file", { path: "notes/new.md", content: "one", expect_hash: null });
    expect(created.status).toBe(200);
    const { hash } = (await created.json()) as { hash: string };
    expect((await call("PUT", "/api/files/proj/file", { path: "notes/new.md", content: "two", expect_hash: sha256("stale") })).status).toBe(409);
    expect((await call("PUT", "/api/files/proj/file", { path: "notes/new.md", content: "two", expect_hash: hash })).status).toBe(200);
    expect(await readFile(path.join(root, "notes", "new.md"), "utf8")).toBe("two");
    expect((await call("DELETE", `/api/files/proj/file?path=${q("notes/new.md")}&hash=${sha256("two")}`)).status).toBe(200);
    expect((await get(`/api/files/proj/file?path=${q("notes/new.md")}`)).status).toBe(404);
  });

  it("serves a real picture with a strict policy and refuses a fake one", async () => {
    await writeFile(path.join(root, "a.png"), Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
    await writeFile(path.join(root, "bad.png"), "<script>alert(1)</script>");
    const ok = await get(`/api/files/proj/media?path=${q("a.png")}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect(ok.headers.get("content-security-policy")).toContain("sandbox");
    expect((await get(`/api/files/proj/media?path=${q("bad.png")}`)).status).toBe(400);
  });

  it("searches", async () => {
    const r: any = await (await get("/api/files/proj/search?q=a.txt")).json();
    expect(r.files).toEqual([{ path: "docs/a.txt", name: "a.txt" }]);
  });

  it("opens and reveals through the system, but only opens what the viewer can show", async () => {
    expect((await call("POST", "/api/files/proj/open", { path: "docs/a.txt", mode: "open" })).status).toBe(200);
    expect((await call("POST", "/api/files/proj/open", { path: "docs", mode: "reveal" })).status).toBe(200);
    await writeFile(path.join(root, "tool.bin"), Buffer.from([0, 1, 2, 0]));
    expect((await call("POST", "/api/files/proj/open", { path: "tool.bin", mode: "open" })).status).toBe(403);
    expect((await call("POST", "/api/files/proj/open", { path: "../x", mode: "open" })).status).toBe(400);
    expect((await call("POST", "/api/files/proj/open", { path: ".env", mode: "open" })).status).toBe(403);
    expect(opened.map((o) => o.mode)).toEqual(["open", "reveal"]);
  });

  it("lists what Claude changed, and undoes it", async () => {
    await writeFile(path.join(root, "README.md"), "# Changed\n");
    const change = await chat.approvals.changes.record(root, { conversation: "c", path: "README.md", before: "# Hi\n", after: "# Changed\n" });
    const list: any = await (await get("/api/files/proj/list")).json();
    expect(list.changed["README.md"]).toMatchObject({ id: change.id, action: "edited" });
    expect(JSON.stringify(list)).not.toContain("# Hi");
    expect((await call("POST", `/api/files/proj/changes/${change.id}/undo`)).status).toBe(200);
    expect(await readFile(path.join(root, "README.md"), "utf8")).toBe("# Hi\n");
    expect((await call("POST", `/api/files/proj/changes/${change.id}/undo`)).status).toBe(409);
  });
});

describe("chat with files", () => {
  const post = (body: unknown) => app.request("/api/chat", { method: "POST", headers: headers(), body: JSON.stringify(body) });

  it("takes attached files and the ask-edit mode in a project, and refuses bad ones before starting", async () => {
    expect((await post({ prompt: "x", project: "proj", files: ["../outside/x.txt"] })).status).toBe(400);
    expect((await post({ prompt: "x", project: "proj", files: [".env"] })).status).toBe(403);
    expect((await post({ prompt: "x", tools: "ask-edit" })).status).toBe(400);
    expect((await post({ prompt: "x", project: "proj", files: Array.from({ length: 11 }, (_, i) => `f${i}`) })).status).toBe(400);
    const ok = await post({ prompt: "look", project: "proj", tools: "ask-edit", files: ["README.md"] });
    expect(ok.status).toBe(200);
    await ok.text();
  });

  it("answers 404 for an approval that is not waiting", async () => {
    const ok = await post({ prompt: "look", project: "proj" });
    await ok.text();
    const list: any = await (await get("/api/chat/conversations")).json();
    const id = list.conversations[0].id;
    expect((await call("POST", `/api/chat/conversations/${id}/approvals/nope`, { decision: "allow" })).status).toBe(404);
    expect((await call("POST", `/api/chat/conversations/${id}/approvals/nope`, { decision: "maybe" })).status).toBe(400);
    const one: any = await (await get(`/api/chat/conversations/${id}`)).json();
    expect(one.approvals).toEqual([]);
  });
});
