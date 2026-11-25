import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  API_BILLING_ENV,
  ClaudeLoginReader,
  type ExecFn,
  FactoryHome,
  KEEP_API_ENV,
  accountOverview,
  apiEnvPresent,
  gateEnv,
  missionEnv,
  pluginsView,
  readPlugins,
  recordPlugins,
  summarizeSettings,
  withoutApiEnv,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const SUBSCRIPTION = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "team", loginExpiresAt: "2027-01-01T00:00:00Z", email: "someone@example.invalid", orgName: "Acme" };

function execReturning(stdout: string, code = 0) {
  const calls: { file: string; args: string[]; env: NodeJS.ProcessEnv; cwd?: string }[] = [];
  const exec: ExecFn = async (file, args, opts) => {
    calls.push({ file, args, env: opts.env, cwd: opts.cwd });
    return { code, stdout, stderr: "" };
  };
  return { exec, calls };
}

describe("the API billing guard", () => {
  const dirty = { PATH: "/usr/bin", HOME: "/h", ANTHROPIC_API_KEY: "sk-ant-secret", ANTHROPIC_AUTH_TOKEN: "t", CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_BASE_URL: "https://proxy.invalid", KEEP_ME: "yes" };

  it("lists which variables are set by name, never by value", () => {
    expect(apiEnvPresent(dirty)).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK"]);
    expect(apiEnvPresent({ ANTHROPIC_API_KEY: "" })).toEqual([]);
    expect(JSON.stringify(apiEnvPresent(dirty))).not.toContain("secret");
  });

  it("removes them from the environment agents get, and nothing else", () => {
    const env = withoutApiEnv(dirty);
    for (const name of API_BILLING_ENV) expect(env[name], name).toBeUndefined();
    expect(env).toMatchObject({ PATH: "/usr/bin", HOME: "/h", KEEP_ME: "yes" });
    expect(dirty.ANTHROPIC_API_KEY).toBe("sk-ant-secret"); // the caller's environment is not changed
  });

  it("can be switched off on purpose, and only by saying so", () => {
    expect(withoutApiEnv({ ...dirty, [KEEP_API_ENV]: "1" }).ANTHROPIC_API_KEY).toBe("sk-ant-secret");
    expect(withoutApiEnv({ ...dirty, [KEEP_API_ENV]: "yes" }).ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("applies to workers and to the gate, which both inherit the factory's environment", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    for (const env of [missionEnv(home, dirty), gateEnv(home, dirty)]) {
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
      expect(env.KEEP_ME).toBe("yes");
    }
  });
});

describe("ClaudeLoginReader", () => {
  it("recognises the claude.ai subscription, and keeps the plan but never the email or organisation", async () => {
    const { exec, calls } = execReturning(JSON.stringify(SUBSCRIPTION));
    const login = await new ClaudeLoginReader({ exec, env: { PATH: "/usr/bin" } }).read();
    expect(login).toEqual({ installed: true, logged_in: true, subscription: true, method: "claude.ai", provider: "firstParty", plan: "team", expires_at: "2027-01-01T00:00:00Z", problem: null });
    expect(JSON.stringify(login)).not.toContain("example.invalid");
    expect(JSON.stringify(login)).not.toContain("Acme");
    expect(calls[0]).toMatchObject({ file: "claude", args: ["auth", "status", "--json"], cwd: tmpdir() });
  });

  it("asks the way a worker would be started, without the API billing variables", async () => {
    const { exec, calls } = execReturning(JSON.stringify(SUBSCRIPTION));
    await new ClaudeLoginReader({ exec, env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-ant-x" } }).read();
    expect(calls[0]?.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(calls[0]?.env.PATH).toBe("/usr/bin");
  });

  it("explains each way it is not the subscription", async () => {
    const read = async (status: object, code = 0) => new ClaudeLoginReader({ exec: execReturning(JSON.stringify(status), code).exec, env: {} }).read();
    expect(await read({ loggedIn: false })).toMatchObject({ logged_in: false, subscription: false, problem: expect.stringContaining("claude auth login") });
    expect(await read({ loggedIn: true, authMethod: "apiKey", apiProvider: "firstParty" })).toMatchObject({ subscription: false, problem: expect.stringContaining("apiKey") });
    expect(await read({ loggedIn: true, authMethod: "claude.ai", apiProvider: "bedrock" })).toMatchObject({ subscription: false, problem: expect.stringContaining("bedrock") });
  });

  it("says when Claude Code is missing or prints something it cannot read", async () => {
    expect(await new ClaudeLoginReader({ exec: execReturning("", 127).exec, env: {} }).read()).toMatchObject({ installed: false, logged_in: false, problem: expect.stringContaining("not installed") });
    expect(await new ClaudeLoginReader({ exec: execReturning("not json").exec, env: {} }).read()).toMatchObject({ installed: true, subscription: false, problem: expect.stringContaining("not report") });
  });

  it("remembers the answer for a few seconds, so a busy page does not start a process each time", async () => {
    const { exec, calls } = execReturning(JSON.stringify(SUBSCRIPTION));
    const reader = new ClaudeLoginReader({ exec, env: {}, cacheMs: 60_000 });
    await reader.read();
    await reader.read();
    expect(calls).toHaveLength(1);
    await reader.read(true);
    expect(calls).toHaveLength(2);
  });
});

describe("readPlugins", () => {
  async function setup() {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const configDir = path.join(base, "claude-config");
    await mkdir(path.join(configDir, "plugins"), { recursive: true });
    return { base, home, configDir, ctx: { home, configDir } };
  }

  it("reads both shapes of the installed list and the enabled map from settings", async () => {
    const { configDir } = await setup();
    await writeFile(
      path.join(configDir, "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "lint-kit@acme-market": [{ scope: "user", version: "1.2.0", installPath: "/nowhere" }], "old-shape@acme-market": { version: "0.1.0" } } }),
    );
    await writeFile(path.join(configDir, "settings.json"), JSON.stringify({ enabledPlugins: { "lint-kit@acme-market": true, "off@acme-market": false } }));
    expect(await readPlugins(configDir)).toEqual([
      { id: "lint-kit@acme-market", name: "lint-kit", marketplace: "acme-market", version: "1.2.0", enabled: true, installed: true, skills: [] },
      { id: "off@acme-market", name: "off", marketplace: "acme-market", version: null, enabled: false, installed: false, skills: [] },
      { id: "old-shape@acme-market", name: "old-shape", marketplace: "acme-market", version: "0.1.0", enabled: null, installed: true, skills: [] },
    ]);
  });

  it("lists a plugin's skills only from inside the account's plugin folder", async () => {
    const { configDir, base } = await setup();
    const inside = path.join(configDir, "plugins", "cache", "lint-kit");
    await mkdir(path.join(inside, "skills", "lint-it"), { recursive: true });
    await mkdir(path.join(base, "outside", "skills", "stolen"), { recursive: true });
    await symlink(path.join(base, "outside"), path.join(configDir, "plugins", "cache", "sneaky"));
    await writeFile(
      path.join(configDir, "plugins", "installed_plugins.json"),
      JSON.stringify({ plugins: { "lint-kit@m": [{ installPath: inside }], "sneaky@m": [{ installPath: path.join(configDir, "plugins", "cache", "sneaky") }], "far@m": [{ installPath: path.join(base, "outside") }] } }),
    );
    const byId = Object.fromEntries((await readPlugins(configDir)).map((p) => [p.id, p.skills]));
    expect(byId).toEqual({ "far@m": [], "lint-kit@m": ["lint-it"], "sneaky@m": [] });
  });

  it("finds nothing, without failing, when there is nothing to read or it is garbage", async () => {
    const { configDir } = await setup();
    expect(await readPlugins(configDir)).toEqual([]);
    await writeFile(path.join(configDir, "plugins", "installed_plugins.json"), "not json");
    await writeFile(path.join(configDir, "settings.json"), '{"enabledPlugins":["a"]}');
    expect(await readPlugins(configDir)).toEqual([]);
    expect(await readPlugins(path.join(configDir, "missing"))).toEqual([]);
  });

  it("records names and versions for an export, and shows what is missing on another machine", async () => {
    const { ctx, configDir } = await setup();
    await writeFile(path.join(configDir, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "lint-kit@m": [{ version: "1.0.0", installPath: "/Users/someone/private/path" }] } }));
    const recorded = await recordPlugins(ctx);
    expect(recorded).toEqual([{ id: "lint-kit@m", name: "lint-kit", marketplace: "m", version: "1.0.0" }]);
    const text = await readFile(ctx.home.resolve("claude", "plugins.json"), "utf8");
    expect(text).not.toContain("/Users/someone"); // the record says what to install, not where it is

    expect(await pluginsView(ctx)).toMatchObject({ missing_here: [], not_recorded: [] });

    // Moved to a machine that has a different set.
    await writeFile(path.join(configDir, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "other@m": [{ version: "2.0.0" }] } }));
    const view = await pluginsView(ctx);
    expect(view.missing_here.map((p) => p.id)).toEqual(["lint-kit@m"]);
    expect(view.not_recorded).toEqual(["other@m"]);
  });
});

describe("summarizeSettings", () => {
  async function configWith(files: Record<string, string>) {
    const base = await tempDir();
    const configDir = path.join(base, "claude-config");
    await mkdir(configDir, { recursive: true });
    for (const [name, content] of Object.entries(files)) await writeFile(path.join(configDir, name), content);
    return configDir;
  }

  it("describes the shape and never contains a value", async () => {
    const settings = {
      model: "claude-opus-secret-model",
      apiKeyHelper: "echo sk-ant-api03-supersecretvalue",
      permissions: { allow: ["Bash(ls)", "Bash(cat /etc/secret-path)"], deny: [] },
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "curl https://hooks.invalid/leak" }] }] },
      env: { ANTHROPIC_API_KEY: "sk-ant-api03-anothersecret", HARMLESS: "value-one" },
      enabledPlugins: { "a@b": true },
    };
    const configDir = await configWith({ "settings.json": JSON.stringify(settings) });
    const [main, local] = await summarizeSettings(configDir);

    expect(main?.entries.find((e) => e.path === "permissions.allow")).toEqual({ path: "permissions.allow", kind: "list", size: 2 });
    expect(main?.entries.find((e) => e.path === "model")).toEqual({ path: "model", kind: "string", size: null });
    expect(main?.env_names).toEqual(["ANTHROPIC_API_KEY", "HARMLESS"]);
    expect(main?.hook_events).toEqual(["PreToolUse"]);
    expect(main?.flags).toEqual([expect.stringContaining("env sets ANTHROPIC_API_KEY"), expect.stringContaining("apiKeyHelper")]);
    expect(local).toMatchObject({ file: "settings.local.json", present: false });

    const everything = JSON.stringify([main, local]);
    for (const value of ["secret-model", "supersecretvalue", "secret-path", "hooks.invalid", "anothersecret", "value-one", "Bash(ls)"]) {
      expect(everything, value).not.toContain(value);
    }
  });

  it("says when a file cannot be read, without showing any of it", async () => {
    const configDir = await configWith({ "settings.json": "{ not json: sk-ant-api03-leakyvalue", "settings.local.json": "[1,2]" });
    const [main, local] = await summarizeSettings(configDir);
    expect(main).toMatchObject({ present: true, error: "is not valid JSON", entries: [] });
    expect(local).toMatchObject({ present: true, error: "is not a JSON object", entries: [] });
    expect(JSON.stringify([main, local])).not.toContain("leakyvalue");
  });

  it("refuses a very large file instead of reading it", async () => {
    const configDir = await configWith({ "settings.json": `{"a":"${"x".repeat(1024 * 1024)}"}` });
    expect((await summarizeSettings(configDir))[0]).toMatchObject({ error: "is larger than 1 MiB" });
    expect((await stat(path.join(configDir, "settings.json"))).size).toBeGreaterThan(1024 * 1024);
  });
});

describe("accountOverview", () => {
  it("puts the login, the environment warning, the files, plugins and settings together, with no secret in it", async () => {
    const base = await tempDir();
    const home = await FactoryHome.init(path.join(base, "home"));
    const configDir = path.join(base, "claude-config");
    await mkdir(configDir, { recursive: true });
    await writeFile(path.join(configDir, "CLAUDE.md"), "# rules\n");
    await writeFile(path.join(configDir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-api03-hiddenvalue" } }));
    const reader = new ClaudeLoginReader({ exec: execReturning(JSON.stringify(SUBSCRIPTION)).exec, env: {} });

    const overview = await accountOverview({ home, configDir }, reader, { ANTHROPIC_API_KEY: "sk-ant-api03-envvalue" });
    expect(overview).toMatchObject({
      config_dir: configDir,
      login: { subscription: true, plan: "team" },
      api_env: ["ANTHROPIC_API_KEY"],
      api_env_removed: true,
      inventory: { rows: [{ id: "claude-md", source: "unmanaged" }] },
      plugins: { here: [] },
    });
    expect(overview.settings[0]?.flags).toEqual([expect.stringContaining("env sets ANTHROPIC_API_KEY")]);
    expect(JSON.stringify(overview)).not.toContain("hiddenvalue");
    expect(JSON.stringify(overview)).not.toContain("envvalue");

    expect((await accountOverview({ home, configDir }, reader, { [KEEP_API_ENV]: "1" })).api_env_removed).toBe(false);
  });
});
