import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClaudeLoginReader, FactoryHome } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const SECRET = `ghp_${"A".repeat(36)}`;
const AGENT = "---\nname: reviewer\ndescription: Reviews diffs\n---\nBe strict.\n";
const STATUS = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "team", email: "someone@example.invalid" });

let base: string;
let configDir: string;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-claude-api-"));
  const home = await FactoryHome.init(path.join(base, "home"));
  configDir = path.join(base, "claude-config");
  await mkdir(configDir, { recursive: true });
  const login = new ClaudeLoginReader({ env: {}, exec: async () => ({ code: 0, stdout: STATUS, stderr: "" }) });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], claude: { configDir, login }, supervisorStatus: () => null });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function call(method: string, url: string, json?: unknown, authed = true) {
  const res = await app.request(url, {
    method,
    headers: { host: HOST, ...(authed ? { authorization: `Bearer ${TOKEN}` } : {}), ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}
const put = async (rel: string, content: string) => {
  const file = path.join(configDir, ...rel.split("/"));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
};
const q = (id: string) => `/api/claude/item?id=${encodeURIComponent(id)}`;

describe("Claude account API", () => {
  it("needs the token on every route", async () => {
    for (const [method, url] of [
      ["GET", "/api/claude"],
      ["GET", q("claude-md")],
      ["POST", "/api/claude/item"],
      ["PUT", "/api/claude/item"],
      ["DELETE", q("claude-md")],
      ["POST", "/api/claude/adopt"],
      ["POST", "/api/claude/pull"],
      ["POST", "/api/claude/install"],
      ["POST", "/api/claude/uninstall"],
      ["POST", "/api/claude/plugins/record"],
    ] as const) {
      expect((await call(method, url, method === "GET" || method === "DELETE" ? undefined : {}, false)).status, `${method} ${url}`).toBe(401);
    }
  });

  it("describes the account without its email or any setting value", async () => {
    await put("CLAUDE.md", "# rules\n");
    await put("settings.json", JSON.stringify({ model: "very-private-model", env: { ANTHROPIC_API_KEY: "sk-ant-api03-hidden" } }));
    const res = await call("GET", "/api/claude");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      config_dir: configDir,
      login: { subscription: true, plan: "team" },
      inventory: { rows: [{ id: "claude-md", source: "unmanaged", actions: ["adopt"] }] },
      plugins: { here: [] },
    });
    expect(res.json.settings[0].flags).toEqual([expect.stringContaining("ANTHROPIC_API_KEY")]);
    const text = JSON.stringify(res.json);
    for (const hidden of ["example.invalid", "very-private-model", "api03-hidden"]) expect(text, hidden).not.toContain(hidden);
  });

  it("adopts, edits, installs, pulls and uninstalls a file, one request each", async () => {
    await put("agents/reviewer.md", AGENT);
    expect((await call("POST", "/api/claude/adopt", { id: "agent:reviewer" })).status).toBe(201);

    let detail = await call("GET", q("agent:reviewer"));
    expect(detail.json).toMatchObject({ content: AGENT, account_content: AGENT, row: { state: "in-sync", installed: true } });

    // Edit in the factory, then push it into the account.
    expect((await call("PUT", "/api/claude/item", { id: "agent:reviewer", content: `${AGENT}More.\n` })).json.row.state).toBe("outdated");
    expect((await call("POST", "/api/claude/install", { id: "agent:reviewer" })).json).toMatchObject({ written: true, plan: { action: "update" } });
    expect(await readFile(path.join(configDir, "agents", "reviewer.md"), "utf8")).toBe(`${AGENT}More.\n`);

    // Edit in the account, then pull it back.
    await put("agents/reviewer.md", `${AGENT}Edited outside.\n`);
    expect((await call("GET", q("agent:reviewer"))).json.row.state).toBe("drift");
    expect((await call("POST", "/api/claude/pull", { id: "agent:reviewer" })).json).toEqual({ pulled: true, backup: null });
    detail = await call("GET", q("agent:reviewer"));
    expect(detail.json).toMatchObject({ content: `${AGENT}Edited outside.\n`, row: { state: "in-sync" } });

    expect((await call("POST", "/api/claude/uninstall", { id: "agent:reviewer" })).json.removed).toBe(true);
    expect((await call("DELETE", q("agent:reviewer"))).json).toEqual({ ok: true });
    expect((await call("GET", q("agent:reviewer"))).status).toBe(404);
  });

  it("asks before it overwrites, and says so with a status a client can act on", async () => {
    await put("agents/reviewer.md", AGENT);
    await call("POST", "/api/claude/adopt", { id: "agent:reviewer" });
    await put("agents/reviewer.md", "my own edit\n");
    const refused = await call("POST", "/api/claude/install", { id: "agent:reviewer" });
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ code: "account-conflict" });
    expect(await readFile(path.join(configDir, "agents", "reviewer.md"), "utf8")).toBe("my own edit\n");

    const done = await call("POST", "/api/claude/install", { id: "agent:reviewer", overwrite: true });
    expect(done.status).toBe(200);
    expect(await readFile(done.json.backup, "utf8")).toBe("my own edit\n");
  });

  it("maps the other problems to statuses too", async () => {
    expect((await call("GET", q("agent:nothing"))).status).toBe(404);
    expect((await call("GET", q("../../etc/passwd"))).json).toMatchObject({ code: "account-invalid" });
    expect((await call("GET", q("agent:../x"))).status).toBe(400);

    await put("CLAUDE.md", `# rules\n${SECRET}\n`);
    const leaky = await call("POST", "/api/claude/adopt", { id: "claude-md" });
    expect(leaky.status).toBe(400);
    expect(leaky.json.error).not.toContain("ghp_");

    await put("agents/reviewer.md", AGENT);
    await call("POST", "/api/claude/adopt", { id: "agent:reviewer" });
    expect((await call("POST", "/api/claude/adopt", { id: "agent:reviewer" })).status).toBe(409);
    expect((await call("DELETE", q("agent:reviewer"))).status).toBe(409); // still installed

    await rm(path.join(configDir, "agents"), { recursive: true });
    await mkdir(path.join(base, "shared"), { recursive: true });
    await symlink(path.join(base, "shared"), path.join(configDir, "agents"));
    expect((await call("POST", "/api/claude/install", { id: "agent:reviewer" })).status).toBe(409);
  });

  it("refuses bodies it does not know", async () => {
    expect((await call("POST", "/api/claude/adopt", { id: "claude-md", extra: 1 })).status).toBe(400);
    expect((await call("POST", "/api/claude/install", { id: "claude-md", overwrite: "yes" })).status).toBe(400);
    expect((await call("PUT", "/api/claude/item", { id: "claude-md" })).status).toBe(400);
    expect((await call("POST", "/api/claude/adopt", {})).status).toBe(400);
  });

  it("records the plugins by name for an export", async () => {
    await mkdir(path.join(configDir, "plugins"), { recursive: true });
    await writeFile(path.join(configDir, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "lint-kit@m": [{ version: "1.0.0", installPath: "/private/place" }] } }));
    const res = await call("POST", "/api/claude/plugins/record");
    expect(res.json).toEqual({ recorded: [{ id: "lint-kit@m", name: "lint-kit", marketplace: "m", version: "1.0.0" }] });
    expect(JSON.stringify((await call("GET", "/api/claude")).json.plugins.recorded)).not.toContain("private");
  });

  it("never touches credentials or settings", async () => {
    await put(".credentials.json", '{"token":"keep"}');
    await put("settings.json", '{"a":1}');
    await put("CLAUDE.md", "# rules\n");
    await call("POST", "/api/claude/adopt", { id: "claude-md" });
    await call("POST", "/api/claude/uninstall", { id: "claude-md" });
    await call("POST", "/api/claude/install", { id: "claude-md" });
    expect(await readFile(path.join(configDir, ".credentials.json"), "utf8")).toBe('{"token":"keep"}');
    expect(await readFile(path.join(configDir, "settings.json"), "utf8")).toBe('{"a":1}');
  });
});

describe("POST /api/claude/item", () => {
  it("writes a new agent, command and CLAUDE.md in the factory, answers 201 with the id, and installs nothing", async () => {
    const agent = await call("POST", "/api/claude/item", { kind: "agent", name: "test-writer", description: "Use when asked to add tests", body: "You write tests." });
    expect(agent).toMatchObject({ status: 201, json: { id: "agent:test-writer" } });
    expect((await call("POST", "/api/claude/item", { kind: "command", name: "frontend/test", description: "Run the tests", body: "Run them" })).json).toEqual({ id: "command:frontend/test" });
    expect((await call("POST", "/api/claude/item", { kind: "claude-md", name: "", body: "# Rules\n" })).json).toEqual({ id: "claude-md" });

    const detail = (await call("GET", q("agent:test-writer"))).json;
    expect(detail.content).toBe("---\nname: test-writer\ndescription: Use when asked to add tests\n---\n\nYou write tests.\n");
    expect(detail.row).toMatchObject({ source: "factory", state: "missing", installed: false, actions: expect.arrayContaining(["install", "edit", "delete"]) });
    await expect(readFile(path.join(configDir, "agents", "test-writer.md"), "utf8")).rejects.toThrow();
    // And it installs like any other.
    expect((await call("POST", "/api/claude/install", { id: "agent:test-writer" })).status).toBe(200);
    expect(await readFile(path.join(configDir, "agents", "test-writer.md"), "utf8")).toContain("name: test-writer");
  });

  it("says what is wrong, with a status a client can act on", async () => {
    await put("agents/theirs.md", AGENT);
    await call("POST", "/api/claude/item", { kind: "agent", name: "mine", description: "d", body: "x" });
    const cases: [object, number, string][] = [
      [{ kind: "agent", name: "x", body: "b" }, 400, "needs a description"],
      [{ kind: "agent", name: "x", description: "d", body: " " }, 400, "needs instructions"],
      [{ kind: "agent", name: "../x", description: "d", body: "b" }, 400, "Invalid name"],
      [{ kind: "command", name: "leak", body: `use ${SECRET}` }, 400, "appears to contain a secret"],
      [{ kind: "agent", name: "mine", description: "d", body: "b" }, 409, "The factory already has"],
      [{ kind: "agent", name: "theirs", description: "d", body: "b" }, 409, "adopt it"],
    ];
    for (const [body, status, message] of cases) {
      const res = await call("POST", "/api/claude/item", body);
      expect(res.status, JSON.stringify(body)).toBe(status);
      expect(res.json.error, JSON.stringify(body)).toContain(message);
      expect(JSON.stringify(res.json)).not.toContain(SECRET);
    }
  });

  it("refuses a body it does not know, a kind it does not know and text that is far too long", async () => {
    for (const body of [{}, { kind: "skill", name: "x", body: "b" }, { kind: "agent", name: "x", body: "b", extra: 1 }, { kind: "agent", body: "b" }, { kind: "agent", name: "x" }, { kind: "agent", name: "x".repeat(401), body: "b" }, { kind: "agent", name: "x", description: "d".repeat(2001), body: "b" }, { kind: "agent", name: "x", description: "d", body: "b".repeat(300_001) }]) {
      const res = await call("POST", "/api/claude/item", body);
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(res.json.error).toBe("invalid request body");
    }
  });
});
