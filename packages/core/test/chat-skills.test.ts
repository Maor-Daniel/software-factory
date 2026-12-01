import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FactoryChatService, ClaudeLoginReader, FactoryHome, buildChatArgs, listChatSkills, readMessages, setLocalPath } from "../src";
import { fakeClaude } from "./fake-claude";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });

async function skill(dir: string, name: string, front: Record<string, string> = {}) {
  await mkdir(path.join(dir, name), { recursive: true });
  const fields = { name, description: `Does ${name}`, ...front };
  await writeFile(path.join(dir, name, "SKILL.md"), `---\n${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\nBody\n`);
}

async function setup() {
  const base = await tempDir("sf-chat-skills-");
  const home = await FactoryHome.init(path.join(base, "home"));
  const globalDir = path.join(base, "claude", "skills");
  const checkout = path.join(base, "checkout");
  await mkdir(checkout, { recursive: true });
  await setLocalPath(home, "demo", checkout);
  const ctx = { home, globalDir };
  const fake = await fakeClaude(base);
  const login = new ClaudeLoginReader({ env: {}, cacheMs: 0, exec: async () => ({ code: 0, stdout: SIGNED_IN, stderr: "" }) });
  const service = new FactoryChatService({ home, login, bin: fake.bin, env: fake.env, skills: ctx });
  return { home, ctx, globalDir, projectDir: path.join(checkout, ".claude", "skills"), fake, service };
}

describe("buildChatArgs with a skill", () => {
  it("sends the skill as a slash prefix after --", () => {
    const args = buildChatArgs({ prompt: "summarise", resume: null, tools: "read-only", instructions: "", skill: "review" });
    expect(args.slice(-2)).toEqual(["--", "/review summarise"]);
  });
});

describe("listChatSkills", () => {
  it("offers valid installed skills, the project one winning a name clash, and hides the rest", async () => {
    const { ctx, globalDir, projectDir } = await setup();
    await skill(globalDir, "alpha");
    await skill(globalDir, "shared", { description: "global one" });
    await skill(projectDir, "shared", { description: "project one" });
    await skill(projectDir, "beta");
    await skill(globalDir, "hidden", { "user-invocable": "false" });
    await mkdir(path.join(globalDir, "broken"), { recursive: true });
    await writeFile(path.join(globalDir, "broken", "SKILL.md"), "no frontmatter");
    // Only in the factory's store, so Claude Code cannot see it.
    await skill(ctx.home.resolve("skills", "global"), "stored-only");

    expect(await listChatSkills(ctx, "demo")).toEqual([
      { name: "alpha", description: "Does alpha", scope: "global" },
      { name: "beta", description: "Does beta", scope: "project" },
      { name: "shared", description: "project one", scope: "project" },
    ]);
    // With no project, only the global folder counts.
    expect((await listChatSkills(ctx, null)).map((s) => s.name)).toEqual(["alpha", "shared"]);
  });

  it("is empty for a project with no checkout and no global folder", async () => {
    const { ctx } = await setup();
    expect(await listChatSkills(ctx, "ghost")).toEqual([]);
  });
});

describe("FactoryChatService with a skill", () => {
  it("runs the message as /name text, and keeps the plain text with the skill beside it", async () => {
    const { fake, service, home, projectDir } = await setup();
    await skill(projectDir, "review");
    const run = await service.send({ prompt: "look at this", project: "demo", skill: "review" });
    for await (const _ of run.events);
    expect((await fake.calls())[0]?.args.at(-1)).toBe("/review look at this");
    expect(await readMessages(home, run.conversation.id)).toMatchObject([{ role: "user", text: "look at this", skill: "review" }, { role: "assistant" }]);
  });

  it("refuses a skill that is not offered, before any process starts", async () => {
    const { fake, service } = await setup();
    await expect(service.send({ prompt: "x", project: "demo", skill: "ghost" })).rejects.toMatchObject({ code: "chat-invalid" });
    await expect(service.send({ prompt: "x", skill: "../etc" })).rejects.toMatchObject({ code: "chat-invalid" });
    expect(await fake.calls()).toEqual([]);
  });
});
