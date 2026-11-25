import { chmod, mkdir, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import {
  type AccountContext,
  FactoryHome,
  accountInventory,
  adoptAccountItem,
  createAccountItem,
  deleteAccountItem,
  getAccountItemDetail,
  installAccountItem,
  itemRef,
  parseItemId,
  planInstallAccountItem,
  pullAccountItem,
  saveAccountItem,
  storePathFor,
  targetPathFor,
  uninstallAccountItem,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const SECRET = `token ${"ghp_"}${"A".repeat(36)}`;
const AGENT = "---\nname: reviewer\ndescription: Reviews diffs\n---\nBe strict.\n";

async function setup() {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  const configDir = path.join(base, "claude-config");
  await mkdir(configDir, { recursive: true });
  const ctx: AccountContext = { home, configDir };
  const put = async (rel: string, content: string | Buffer) => {
    const file = path.join(configDir, ...rel.split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
    return file;
  };
  const read = (rel: string) => readFile(path.join(configDir, ...rel.split("/")), "utf8");
  const store = (id: string) => readFile(storePathFor(ctx, parseItemId(id)), "utf8");
  const row = async (id: string) => (await accountInventory(ctx)).rows.find((r) => r.id === id);
  return { base, home, configDir, ctx, put, read, store, row };
}

describe("item ids", () => {
  it("maps ids to the same place in the account and in the factory", async () => {
    const { ctx } = await setup();
    expect(itemRef("claude-md", "")).toMatchObject({ id: "claude-md", name: "CLAUDE.md", rel: "CLAUDE.md" });
    expect(parseItemId("agent:reviewer")).toMatchObject({ kind: "agent", rel: "agents/reviewer.md" });
    expect(parseItemId("command:frontend/test")).toMatchObject({ kind: "command", rel: "commands/frontend/test.md" });
    expect(targetPathFor(ctx, parseItemId("agent:reviewer"))).toBe(path.join(ctx.configDir, "agents", "reviewer.md"));
    expect(storePathFor(ctx, parseItemId("agent:reviewer"))).toBe(path.join(ctx.home.root, "claude", "agents", "reviewer.md"));
  });

  it("refuses ids that could leave the folder or name something else", async () => {
    for (const bad of ["", "foo", "agent:", "agent:../x", "agent:a/b", "agent:.hidden", "agent:a b", "command:a/../b", "command:/abs", "command:a/b/c/d/e", "agent:x.md/../..", "claude-md:x", "CLAUDE.md"]) {
      expect(() => parseItemId(bad), bad).toThrowError(expect.objectContaining({ code: "account-invalid" }));
    }
  });
});

describe("accountInventory", () => {
  it("lists what the account holds, with descriptions, and what is not carried yet can be adopted", async () => {
    const { ctx, put } = await setup();
    await put("CLAUDE.md", "# My rules\n");
    await put("agents/reviewer.md", AGENT);
    await put("commands/ship.md", "---\ndescription: Ship it\n---\nRun the release.\n");
    await put("commands/frontend/test.md", "Run the UI tests.\n");

    const { rows, notes } = await accountInventory(ctx);
    expect(rows.map((r) => [r.id, r.source, r.actions.join()])).toEqual([
      ["claude-md", "unmanaged", "adopt"],
      ["agent:reviewer", "unmanaged", "adopt"],
      ["command:frontend/test", "unmanaged", "adopt"],
      ["command:ship", "unmanaged", "adopt"],
    ]);
    expect(rows.find((r) => r.id === "agent:reviewer")?.description).toBe("Reviews diffs");
    expect(rows.find((r) => r.id === "command:ship")?.description).toBe("Ship it");
    expect(notes).toEqual([]);
  });

  it("warns about an agent that Claude Code could not use, without refusing it", async () => {
    const { ctx, put } = await setup();
    await put("agents/bare.md", "No frontmatter here.\n");
    await put("agents/half.md", "---\nname: half\n---\nBody\n");
    const { rows } = await accountInventory(ctx);
    expect(rows.find((r) => r.id === "agent:bare")).toMatchObject({ warnings: [expect.stringContaining("no frontmatter")], actions: ["adopt"] });
    expect(rows.find((r) => r.id === "agent:half")?.warnings).toEqual(["The frontmatter has no description"]);
  });

  it("leaves symlinks alone, skips names it cannot manage, and says what it skipped", async () => {
    const { ctx, put, base, configDir } = await setup();
    await put("agents/real.md", AGENT);
    await mkdir(path.join(base, "dotfiles"), { recursive: true });
    await writeFile(path.join(base, "dotfiles", "CLAUDE.md"), "# linked\n");
    await symlink(path.join(base, "dotfiles", "CLAUDE.md"), path.join(configDir, "CLAUDE.md"));
    await put("agents/has space.md", AGENT);
    await put("agents/.hidden.md", AGENT);
    await put("agents/notes.txt", "not markdown");

    const { rows, notes } = await accountInventory(ctx);
    expect(rows.find((r) => r.id === "claude-md")).toMatchObject({ source: "linked", actions: [], note: expect.stringContaining("symlink") });
    expect(rows.map((r) => r.id)).toEqual(["claude-md", "agent:real"]);
    expect(notes).toEqual([expect.stringContaining("1 files or folders were skipped")]);
  });

  it("does not list the files of a folder that is itself a symlink", async () => {
    const { ctx, base, configDir } = await setup();
    await mkdir(path.join(base, "shared-agents"), { recursive: true });
    await writeFile(path.join(base, "shared-agents", "a.md"), AGENT);
    await symlink(path.join(base, "shared-agents"), path.join(configDir, "agents"));
    const { rows, notes } = await accountInventory(ctx);
    expect(rows).toEqual([]);
    expect(notes).toEqual(["agents is a symlink to another folder, so its files are not listed"]);
  });

  it("refuses to carry a file with a secret, or a file that is not text or is too large", async () => {
    const { ctx, put } = await setup();
    await put("CLAUDE.md", `# rules\n${SECRET}\n`);
    await put("agents/bin.md", Buffer.from([0x23, 0x00, 0x01, 0x02]));
    await put("agents/big.md", "x".repeat(300 * 1024));
    const { rows } = await accountInventory(ctx);
    expect(rows.find((r) => r.id === "claude-md")).toMatchObject({ actions: [], problems: [expect.stringContaining("secret (github-token, line 2)")] });
    expect(rows.find((r) => r.id === "agent:bin")?.problems).toEqual(["is not a text file"]);
    expect(rows.find((r) => r.id === "agent:big")?.problems).toEqual(["is larger than 256 KiB"]);
    // The finding names the rule and the line, never the secret itself.
    expect(JSON.stringify(rows)).not.toContain("ghp_");
  });
});

describe("adoptAccountItem", () => {
  it("copies the account's file into the factory and leaves the account's file untouched", async () => {
    const { ctx, put, store, row, configDir } = await setup();
    const file = await put("CLAUDE.md", "# My rules\n");
    await utimes(file, new Date(2020, 0, 1), new Date(2020, 0, 1));
    const before = await stat(file);

    const res = await adoptAccountItem(ctx, "claude-md");
    expect(res.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await store("claude-md")).toBe("# My rules\n");
    expect(await row("claude-md")).toMatchObject({ source: "factory", state: "in-sync", installed: true, inStore: true });
    expect((await stat(path.join(configDir, "CLAUDE.md"))).mtimeMs).toBe(before.mtimeMs);
  });

  it("refuses what it must not carry, and says why", async () => {
    const { ctx, put, base, configDir } = await setup();
    await expect(adoptAccountItem(ctx, "agent:nothing")).rejects.toMatchObject({ code: "account-not-found" });
    await put("agents/leaky.md", `${AGENT}${SECRET}\n`);
    await expect(adoptAccountItem(ctx, "agent:leaky")).rejects.toMatchObject({ code: "account-invalid", message: expect.stringContaining("secret") });
    await writeFile(path.join(base, "elsewhere.md"), AGENT);
    await mkdir(path.join(configDir, "agents"), { recursive: true });
    await symlink(path.join(base, "elsewhere.md"), path.join(configDir, "agents", "linked.md"));
    await expect(adoptAccountItem(ctx, "agent:linked")).rejects.toMatchObject({ code: "account-blocked" });
    await put("agents/reviewer.md", AGENT);
    await adoptAccountItem(ctx, "agent:reviewer");
    await expect(adoptAccountItem(ctx, "agent:reviewer")).rejects.toMatchObject({ code: "account-exists" });
    // Nothing leaked into the factory.
    await expect(stat(storePathFor(ctx, parseItemId("agent:leaky")))).rejects.toThrow();
    await expect(stat(storePathFor(ctx, parseItemId("agent:linked")))).rejects.toThrow();
  });
});

describe("how the account and the factory relate", () => {
  it("shows an edit made in the account as drift, an edit in the factory as outdated, and both as a conflict", async () => {
    const { ctx, put, row } = await setup();
    await put("agents/reviewer.md", AGENT);
    await adoptAccountItem(ctx, "agent:reviewer");
    expect((await row("agent:reviewer"))?.state).toBe("in-sync");

    await put("agents/reviewer.md", `${AGENT}Also check tests.\n`);
    expect(await row("agent:reviewer")).toMatchObject({ state: "drift", actions: expect.arrayContaining(["overwrite", "pull", "uninstall"]) });

    await saveAccountItem(ctx, "agent:reviewer", `${AGENT}Different edit.\n`);
    expect(await row("agent:reviewer")).toMatchObject({ state: "conflict", actions: expect.arrayContaining(["overwrite", "pull"]) });

    await put("agents/reviewer.md", AGENT); // the account goes back to what was installed
    expect(await row("agent:reviewer")).toMatchObject({ state: "outdated", actions: expect.arrayContaining(["install"]) });
  });

  it("calls a file the factory did not write, and that differs, a foreign copy", async () => {
    const { ctx, put, row } = await setup();
    await put("agents/reviewer.md", AGENT);
    await mkdir(path.dirname(storePathFor(ctx, parseItemId("agent:reviewer"))), { recursive: true });
    await writeFile(storePathFor(ctx, parseItemId("agent:reviewer")), `${AGENT}Factory version.\n`);
    expect(await row("agent:reviewer")).toMatchObject({ state: "foreign-copy", installed: false, actions: expect.arrayContaining(["overwrite", "pull", "delete"]) });
  });
});

describe("installAccountItem", () => {
  async function carried(content = AGENT) {
    const ctx = await setup();
    await ctx.put("agents/reviewer.md", content);
    await adoptAccountItem(ctx.ctx, "agent:reviewer");
    await uninstallAccountItem(ctx.ctx, "agent:reviewer");
    return ctx;
  }

  it("creates the file and its folder, then reports nothing to do", async () => {
    const { ctx, read, row, configDir } = await carried();
    await rm(path.join(configDir, "agents"), { recursive: true, force: true });
    const res = await installAccountItem(ctx, "agent:reviewer");
    expect(res).toMatchObject({ written: true, backup: null, plan: { action: "create" } });
    expect(await read("agents/reviewer.md")).toBe(AGENT);
    expect((await row("agent:reviewer"))?.state).toBe("in-sync");
    expect(await installAccountItem(ctx, "agent:reviewer")).toMatchObject({ written: false, plan: { action: "noop" } });
  });

  it("updates a file the factory wrote when only the factory's copy changed", async () => {
    const { ctx, read } = await carried();
    await installAccountItem(ctx, "agent:reviewer");
    await saveAccountItem(ctx, "agent:reviewer", `${AGENT}More.\n`);
    expect(await planInstallAccountItem(ctx, "agent:reviewer")).toMatchObject({ action: "update", reason: null });
    expect(await installAccountItem(ctx, "agent:reviewer")).toMatchObject({ written: true, backup: null });
    expect(await read("agents/reviewer.md")).toBe(`${AGENT}More.\n`);
  });

  it("asks before replacing an edit made in the account, and keeps the old content when it does", async () => {
    const { ctx, put, read, home } = await carried();
    await installAccountItem(ctx, "agent:reviewer");
    await put("agents/reviewer.md", "My own edit that is not in the factory.\n");

    await expect(installAccountItem(ctx, "agent:reviewer")).rejects.toMatchObject({ code: "account-conflict", message: expect.stringContaining("edited outside the factory") });
    expect(await read("agents/reviewer.md")).toBe("My own edit that is not in the factory.\n");

    const res = await installAccountItem(ctx, "agent:reviewer", { overwrite: true });
    expect(res.plan.action).toBe("overwrite");
    expect(await read("agents/reviewer.md")).toBe(AGENT);
    expect(res.backup).not.toBeNull();
    expect(res.backup?.startsWith(path.join(home.root, ".local", "backups", "claude"))).toBe(true);
    expect(await readFile(res.backup as string, "utf8")).toBe("My own edit that is not in the factory.\n");
  });

  it("never writes through a symlink, whether it is the file or a folder above it", async () => {
    const { ctx, base, configDir } = await carried();
    // The file is a link into a dotfiles repo.
    await mkdir(path.join(configDir, "agents"), { recursive: true });
    await mkdir(path.join(base, "dotfiles"), { recursive: true });
    await writeFile(path.join(base, "dotfiles", "reviewer.md"), "dotfiles copy\n");
    await symlink(path.join(base, "dotfiles", "reviewer.md"), path.join(configDir, "agents", "reviewer.md"));
    await expect(installAccountItem(ctx, "agent:reviewer", { overwrite: true })).rejects.toMatchObject({ code: "account-blocked", message: expect.stringContaining("symlink") });
    expect(await readFile(path.join(base, "dotfiles", "reviewer.md"), "utf8")).toBe("dotfiles copy\n");

    // The whole folder is a link.
    await rm(path.join(configDir, "agents"), { recursive: true });
    await mkdir(path.join(base, "shared"), { recursive: true });
    await symlink(path.join(base, "shared"), path.join(configDir, "agents"));
    await expect(installAccountItem(ctx, "agent:reviewer")).rejects.toMatchObject({ code: "account-blocked", message: expect.stringContaining("agents is a symlink") });
    expect(await readdir(path.join(base, "shared"))).toEqual([]);
  });

  it("will not install a factory file that has a secret in it", async () => {
    const { ctx, home } = await carried();
    await writeFile(storePathFor(ctx, parseItemId("agent:reviewer")), `${AGENT}${SECRET}\n`);
    await expect(installAccountItem(ctx, "agent:reviewer")).rejects.toMatchObject({ code: "account-invalid" });
    void home;
  });
});

describe("pullAccountItem", () => {
  it("takes an edit made in the account into the factory without asking, because the factory's copy had no edits", async () => {
    const { ctx, put, store, row } = await setup();
    await put("CLAUDE.md", "# v1\n");
    await adoptAccountItem(ctx, "claude-md");
    await put("CLAUDE.md", "# v2 edited in the account\n");
    expect((await row("claude-md"))?.state).toBe("drift");

    expect(await pullAccountItem(ctx, "claude-md")).toEqual({ pulled: true, backup: null });
    expect(await store("claude-md")).toBe("# v2 edited in the account\n");
    expect((await row("claude-md"))?.state).toBe("in-sync");
    expect(await pullAccountItem(ctx, "claude-md")).toEqual({ pulled: false, backup: null });
  });

  it("asks before replacing a factory copy that has edits of its own, and keeps them", async () => {
    const { ctx, put, store, read } = await setup();
    await put("CLAUDE.md", "# v1\n");
    await adoptAccountItem(ctx, "claude-md");
    await saveAccountItem(ctx, "claude-md", "# factory edit\n");
    await put("CLAUDE.md", "# account edit\n");

    await expect(pullAccountItem(ctx, "claude-md")).rejects.toMatchObject({ code: "account-conflict", message: expect.stringContaining("edits that are not in the account") });
    expect(await store("claude-md")).toBe("# factory edit\n");

    const res = await pullAccountItem(ctx, "claude-md", { overwrite: true });
    expect(await store("claude-md")).toBe("# account edit\n");
    expect(await readFile(res.backup as string, "utf8")).toBe("# factory edit\n");
    expect(await read("CLAUDE.md")).toBe("# account edit\n");
  });

  it("will not pull a file with a secret in it, or one that is not there", async () => {
    const { ctx, put, store } = await setup();
    await put("CLAUDE.md", "# v1\n");
    await adoptAccountItem(ctx, "claude-md");
    await put("CLAUDE.md", `# v2\n${SECRET}\n`);
    await expect(pullAccountItem(ctx, "claude-md")).rejects.toMatchObject({ code: "account-invalid" });
    expect(await store("claude-md")).toBe("# v1\n");
    await rm(path.join(ctx.configDir, "CLAUDE.md"));
    await expect(pullAccountItem(ctx, "claude-md")).rejects.toMatchObject({ code: "account-blocked" });
    await expect(pullAccountItem(ctx, "agent:none")).rejects.toMatchObject({ code: "account-not-found" });
  });
});

describe("uninstallAccountItem", () => {
  it("removes a file the factory installed and keeps the factory's copy", async () => {
    const { ctx, put, store, row, configDir } = await setup();
    await put("agents/reviewer.md", AGENT);
    await adoptAccountItem(ctx, "agent:reviewer");
    expect(await uninstallAccountItem(ctx, "agent:reviewer")).toEqual({ removed: true, backup: null });
    await expect(stat(path.join(configDir, "agents", "reviewer.md"))).rejects.toThrow();
    expect(await store("agent:reviewer")).toBe(AGENT);
    expect(await row("agent:reviewer")).toMatchObject({ state: "missing", installed: false });
    expect(await uninstallAccountItem(ctx, "agent:reviewer")).toEqual({ removed: false, backup: null });
  });

  it("keeps an edited file unless forced, and then keeps a copy of it", async () => {
    const { ctx, put, configDir } = await setup();
    await put("agents/reviewer.md", AGENT);
    await adoptAccountItem(ctx, "agent:reviewer");
    await put("agents/reviewer.md", "edited\n");
    await expect(uninstallAccountItem(ctx, "agent:reviewer")).rejects.toMatchObject({ code: "account-conflict" });
    const res = await uninstallAccountItem(ctx, "agent:reviewer", { force: true });
    expect(res.removed).toBe(true);
    expect(await readFile(res.backup as string, "utf8")).toBe("edited\n");
    await expect(stat(path.join(configDir, "agents", "reviewer.md"))).rejects.toThrow();
  });

  it("will not remove a file it did not install", async () => {
    const { ctx, put, read } = await setup();
    await put("CLAUDE.md", "# mine\n");
    await expect(uninstallAccountItem(ctx, "claude-md")).rejects.toMatchObject({ code: "account-blocked", message: expect.stringContaining("did not install") });
    expect(await read("CLAUDE.md")).toBe("# mine\n");
  });
});

describe("saveAccountItem and deleteAccountItem", () => {
  it("edits the factory's copy after checking it, and never the account's file", async () => {
    const { ctx, put, read, store } = await setup();
    await put("CLAUDE.md", "# v1\n");
    await adoptAccountItem(ctx, "claude-md");
    await saveAccountItem(ctx, "claude-md", "# v2\n");
    expect(await store("claude-md")).toBe("# v2\n");
    expect(await read("CLAUDE.md")).toBe("# v1\n");
    await expect(saveAccountItem(ctx, "claude-md", `# v3\n${SECRET}\n`)).rejects.toMatchObject({ code: "account-invalid" });
    await expect(saveAccountItem(ctx, "claude-md", "x".repeat(300 * 1024))).rejects.toMatchObject({ code: "account-invalid" });
    await expect(saveAccountItem(ctx, "agent:none", "x")).rejects.toMatchObject({ code: "account-not-found" });
    expect(await store("claude-md")).toBe("# v2\n");
  });

  it("deletes the factory's copy only while it is not installed", async () => {
    const { ctx, put } = await setup();
    await put("agents/reviewer.md", AGENT);
    await adoptAccountItem(ctx, "agent:reviewer");
    await expect(deleteAccountItem(ctx, "agent:reviewer")).rejects.toMatchObject({ code: "account-conflict", message: expect.stringContaining("Uninstall it") });
    await uninstallAccountItem(ctx, "agent:reviewer");
    await deleteAccountItem(ctx, "agent:reviewer");
    await expect(deleteAccountItem(ctx, "agent:reviewer")).rejects.toMatchObject({ code: "account-not-found" });
  });
});

describe("getAccountItemDetail", () => {
  it("shows both sides and a diff from the account's file to the factory's copy", async () => {
    const { ctx, put } = await setup();
    await put("CLAUDE.md", "# v1\nkeep\n");
    await adoptAccountItem(ctx, "claude-md");
    await saveAccountItem(ctx, "claude-md", "# v2\nkeep\n");
    const d = await getAccountItemDetail(ctx, "claude-md");
    expect(d.content).toBe("# v2\nkeep\n");
    expect(d.account_content).toBe("# v1\nkeep\n");
    expect(d.plan).toMatchObject({ action: "update" });
    expect(d.patch).toContain("-# v1");
    expect(d.patch).toContain("+# v2");
    await expect(getAccountItemDetail(ctx, "agent:none")).rejects.toMatchObject({ code: "account-not-found" });
  });

  it("shows the account's file for something the factory does not carry yet", async () => {
    const { ctx, put } = await setup();
    await put("commands/ship.md", "Run the release.\n");
    const d = await getAccountItemDetail(ctx, "command:ship");
    expect(d).toMatchObject({ content: "Run the release.\n", plan: null, patch: null, row: { source: "unmanaged" } });
  });
});

describe("what it never touches", () => {
  it("leaves every other file in the Claude folder exactly as it was", async () => {
    const { ctx, put, configDir } = await setup();
    const decoys: Record<string, string> = {
      "settings.json": '{"permissions":{"allow":["Bash(ls)"]}}',
      "settings.local.json": '{"env":{"X":"1"}}',
      ".credentials.json": '{"claudeAiOauth":"not-a-real-token"}',
      "skills/lavish/SKILL.md": "---\nname: lavish\n---\n",
      "projects/p/session.jsonl": "{}\n",
    };
    for (const [rel, content] of Object.entries(decoys)) await put(rel, content);
    await chmod(path.join(configDir, ".credentials.json"), 0o600);

    await put("CLAUDE.md", "# v1\n");
    await put("agents/reviewer.md", AGENT);
    await adoptAccountItem(ctx, "claude-md");
    await adoptAccountItem(ctx, "agent:reviewer");
    await put("CLAUDE.md", "# edited\n");
    await pullAccountItem(ctx, "claude-md");
    await installAccountItem(ctx, "agent:reviewer");
    await uninstallAccountItem(ctx, "agent:reviewer");

    for (const [rel, content] of Object.entries(decoys)) expect(await readFile(path.join(configDir, ...rel.split("/")), "utf8"), rel).toBe(content);
    expect((await stat(path.join(configDir, ".credentials.json"))).mode & 0o777).toBe(0o600);
    // And the factory never listed them as things it could carry.
    expect((await accountInventory(ctx)).rows.map((r) => r.id).sort()).toEqual(["agent:reviewer", "claude-md"]);
  });
});

describe("createAccountItem", () => {
  it("writes a new agent with the frontmatter Claude Code needs, in the factory, and does not install it", async () => {
    const { ctx, configDir, store, row } = await setup();
    expect(await createAccountItem(ctx, { kind: "agent", name: "test-writer", description: "Use when asked to add tests", body: "You write tests.\n\nBe thorough.\r\n" })).toEqual({ id: "agent:test-writer" });
    expect(await store("agent:test-writer")).toBe("---\nname: test-writer\ndescription: Use when asked to add tests\n---\n\nYou write tests.\n\nBe thorough.\n");
    expect(await readdir(configDir)).toEqual([]);
    expect(await row("agent:test-writer")).toMatchObject({ source: "factory", inStore: true, installed: false, description: "Use when asked to add tests", problems: [], warnings: [] });
  });

  it("tidies line endings in the text and folds line breaks in the description into spaces", async () => {
    const { ctx, store } = await setup();
    await createAccountItem(ctx, { kind: "agent", name: "tidy", description: "Use when\n  asked\r\nto test", body: "line one\r\nline two\rline three\n\n" });
    const text = await store("agent:tidy");
    expect(text).toBe("---\nname: tidy\ndescription: Use when asked to test\n---\n\nline one\nline two\nline three\n");
    expect(text).not.toContain("\r");
  });

  it("quotes a description that needs it and keeps a long one on a single line", async () => {
    const { ctx, store } = await setup();
    for (const [i, description] of ["Use when: asked", "- a dash first", `${"long words ".repeat(30)}end`, "has # and 'quotes'"].entries()) {
      await createAccountItem(ctx, { kind: "agent", name: `a${i}`, description, body: "x" });
      const text = await store(`agent:a${i}`);
      expect(text.split("\n").indexOf("---", 1), description).toBe(3);
      expect(frontmatterOf(text).description, description).toBe(description);
    }
  });

  it("writes a command, with a description only when there is one, in a folder of commands if it is named that way", async () => {
    const { ctx, store } = await setup();
    await createAccountItem(ctx, { kind: "command", name: "frontend/test", description: "Run the tests", body: "Run the tests for $ARGUMENTS" });
    expect(await store("command:frontend/test")).toBe("---\ndescription: Run the tests\n---\n\nRun the tests for $ARGUMENTS\n");
    await createAccountItem(ctx, { kind: "command", name: "ship", body: "Ship it" });
    expect(await store("command:ship")).toBe("Ship it\n");
    await createAccountItem(ctx, { kind: "command", name: "blank", description: "   ", body: "x" });
    expect(await store("command:blank")).toBe("x\n");
  });

  it("writes the global instructions when there are none, and never needs a name", async () => {
    const { ctx, store } = await setup();
    await createAccountItem(ctx, { kind: "claude-md", name: "ignored", description: "ignored too", body: "# My rules\n\nBe brief.\n" });
    expect(await store("claude-md")).toBe("# My rules\n\nBe brief.\n");
  });

  it("says what is missing, and writes nothing, for an agent without a description or any item without text", async () => {
    const { ctx, home } = await setup();
    await expect(createAccountItem(ctx, { kind: "agent", name: "a", description: " ", body: "x" })).rejects.toMatchObject({ code: "account-invalid", message: expect.stringContaining("says when Claude should use it") });
    await expect(createAccountItem(ctx, { kind: "agent", name: "a", body: "x" })).rejects.toMatchObject({ code: "account-invalid" });
    await expect(createAccountItem(ctx, { kind: "agent", name: "a", description: "d", body: " \n " })).rejects.toMatchObject({ message: expect.stringContaining("needs instructions") });
    await expect(createAccountItem(ctx, { kind: "command", name: "c", body: "" })).rejects.toMatchObject({ message: expect.stringContaining("needs the prompt") });
    await expect(createAccountItem(ctx, { kind: "claude-md", name: "", body: "" })).rejects.toMatchObject({ message: expect.stringContaining("needs some text") });
    expect(await readdir(path.join(home.root, "claude")).catch(() => [])).toEqual([]);
  });

  it("refuses a name that is not one, and one that could reach out of the folder", async () => {
    const { ctx, home } = await setup();
    for (const [kind, name] of [["agent", ""], ["agent", "a/b"], ["agent", "../x"], ["agent", ".hidden"], ["agent", "has space"], ["command", "a/../b"], ["command", "/abs"], ["command", "a/b/c/d/e"], ["command", "x".repeat(101)]] as const) {
      await expect(createAccountItem(ctx, { kind, name, description: "d", body: "x" }), `${kind} ${name}`).rejects.toMatchObject({ code: "account-invalid" });
    }
    expect(await readdir(path.join(home.root, "claude")).catch(() => [])).toEqual([]);
  });

  it("refuses a secret, naming where and never what, and text that is too large", async () => {
    const { ctx } = await setup();
    const err = await createAccountItem(ctx, { kind: "command", name: "leak", body: `use ${SECRET}` }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "account-invalid", message: expect.stringContaining("appears to contain a secret") });
    expect((err as Error).message).not.toContain("ghp_");
    await expect(createAccountItem(ctx, { kind: "command", name: "big", body: "x".repeat(300 * 1024) })).rejects.toMatchObject({ message: expect.stringContaining("larger than 256 KiB") });
  });

  it("will not write over what the factory has, and sends the person to adopt what the account has", async () => {
    const { ctx, put, store } = await setup();
    await createAccountItem(ctx, { kind: "agent", name: "mine", description: "d", body: "first" });
    await expect(createAccountItem(ctx, { kind: "agent", name: "mine", description: "d", body: "second" })).rejects.toMatchObject({ code: "account-exists", message: expect.stringContaining("The factory already has") });
    expect(await store("agent:mine")).toContain("first");

    await put("agents/theirs.md", AGENT);
    await expect(createAccountItem(ctx, { kind: "agent", name: "theirs", description: "d", body: "x" })).rejects.toMatchObject({ code: "account-exists", message: expect.stringContaining("adopt it") });
    await put("CLAUDE.md", "# Existing\n");
    await expect(createAccountItem(ctx, { kind: "claude-md", name: "", body: "# New\n" })).rejects.toMatchObject({ code: "account-exists" });
  });

  it("makes something that installs like any other file", async () => {
    const { ctx, read } = await setup();
    await createAccountItem(ctx, { kind: "command", name: "frontend/test", description: "Run the tests", body: "Run them" });
    await installAccountItem(ctx, "command:frontend/test");
    expect(await read("commands/frontend/test.md")).toBe("---\ndescription: Run the tests\n---\n\nRun them\n");
  });
});

/** The frontmatter of a text, read back as data. */
function frontmatterOf(text: string): Record<string, unknown> {
  return parse(/^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "") as Record<string, unknown>;
}
