import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FactoryHome,
  type SkillScope,
  type SkillsContext,
  type ExecFn,
  GENERATOR_SYSTEM_PROMPT,
  MAX_MESSAGES,
  createSkill,
  generateSkillTurn,
  runCommand,
  skillDraftProblems,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const GLOBAL: SkillScope = { kind: "global" };
const GOOD = { name: "commit-message", description: "Write commit messages. Use when the user asks for one.", body: "# Commit messages\n\n1. Read the diff.\n2. Write the subject." };
const user = (content: string) => ({ role: "user" as const, content });

async function setup() {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  const globalDir = path.join(base, "claude", "skills");
  await mkdir(globalDir, { recursive: true });
  const ctx: SkillsContext = { home, globalDir };
  return { ctx };
}

/** What `claude -p --output-format json` prints: the answer is a JSON string in `result`. */
const envelope = (answer: unknown) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: typeof answer === "string" ? answer : JSON.stringify(answer) });

function fake(...outputs: { code?: number; stdout?: string; stderr?: string }[]) {
  const calls: { file: string; args: string[]; env: NodeJS.ProcessEnv; input?: string; cwd?: string }[] = [];
  const exec: ExecFn = async (file, args, o) => {
    calls.push({ file, args, env: o.env, input: o.input, cwd: o.cwd });
    const next = outputs[Math.min(calls.length - 1, outputs.length - 1)] as (typeof outputs)[number];
    return { code: next.code ?? 0, stdout: next.stdout ?? "", stderr: next.stderr ?? "" };
  };
  return { exec, calls };
}

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

describe("generateSkillTurn", () => {
  it("runs claude with no tools, settings or session, on the subscription, and returns a checked draft", async () => {
    const { ctx } = await setup();
    const { exec, calls } = fake({ stdout: envelope({ reply: "Drafted it.", draft: GOOD }) });
    const env = { PATH: "/bin", ANTHROPIC_API_KEY: "sk-x", ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_BASE_URL: "https://x", CLAUDE_CODE_USE_BEDROCK: "1" };
    const res = await generateSkillTurn(ctx, GLOBAL, { messages: [user("commit messages")] }, { exec, env, model: "haiku" });
    expect(res).toEqual({ reply: "Drafted it.", draft: { ...GOOD, problems: [], exists: false } });

    const [call] = calls;
    expect(call?.file).toBe("claude");
    expect(call?.args).toContain("-p");
    expect(flag(call?.args ?? [], "--tools")).toBe("");
    expect(flag(call?.args ?? [], "--setting-sources")).toBe("");
    expect(call?.args).toContain("--no-session-persistence");
    expect(flag(call?.args ?? [], "--output-format")).toBe("json");
    expect(flag(call?.args ?? [], "--model")).toBe("haiku");
    expect(flag(call?.args ?? [], "--system-prompt")).toBe(GENERATOR_SYSTEM_PROMPT);
    expect(JSON.parse(flag(call?.args ?? [], "--json-schema") ?? "").required).toEqual(["reply"]);
    // The conversation is on stdin, not in argv, and the run happens in an empty folder.
    expect(call?.input).toContain("commit messages");
    expect(call?.args.join(" ")).not.toContain("commit messages");
    expect(call?.cwd).not.toBe(process.cwd());
    // Nothing that would bill an API key reaches the model.
    expect(call?.env.PATH).toBe("/bin");
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK"]) expect(call?.env[name]).toBeUndefined();
  });

  it("returns no draft when the model asks a question", async () => {
    const { ctx } = await setup();
    const { exec } = fake({ stdout: envelope({ reply: "Which language?" }) });
    expect(await generateSkillTurn(ctx, GLOBAL, { messages: [user("tests")] }, { exec })).toEqual({ reply: "Which language?", draft: null });
  });

  it("accepts a fenced answer and structured_output", async () => {
    const { ctx } = await setup();
    const fenced = fake({ stdout: envelope(`\`\`\`json\n${JSON.stringify({ reply: "ok", draft: GOOD })}\n\`\`\``) });
    expect((await generateSkillTurn(ctx, GLOBAL, { messages: [user("x")] }, { exec: fenced.exec })).draft?.name).toBe("commit-message");
    const structured = fake({ stdout: JSON.stringify({ is_error: false, result: "", structured_output: { reply: "ok", draft: GOOD } }) });
    expect((await generateSkillTurn(ctx, GLOBAL, { messages: [user("x")] }, { exec: structured.exec })).draft?.name).toBe("commit-message");
  });

  it("sends the current draft and its problems, and the whole conversation", async () => {
    const { ctx } = await setup();
    const { exec, calls } = fake({ stdout: envelope({ reply: "Fixed.", draft: GOOD }) });
    const bad = { ...GOOD, name: "has space" };
    await generateSkillTurn(ctx, GLOBAL, { messages: [user("first"), { role: "assistant", content: "draft" }, user("rename it")], draft: bad }, { exec });
    const input = calls[0]?.input ?? "";
    expect(input).toContain("[user]\nfirst");
    expect(input).toContain("[assistant]\ndraft");
    expect(input).toContain("name: has space");
    expect(input).toContain("<draft_problems>");
    expect(input).toContain("Invalid skill name");
  });

  it("asks again once when the answer is not JSON, and uses the second answer", async () => {
    const { ctx } = await setup();
    const { exec, calls } = fake({ stdout: envelope("Sure! Here you go") }, { stdout: envelope({ reply: "ok", draft: GOOD }) });
    const res = await generateSkillTurn(ctx, GLOBAL, { messages: [user("x")] }, { exec });
    expect(res.draft?.name).toBe("commit-message");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.input).toContain("could not be used");
  });

  it("gives up with skill-unavailable when the answer is unusable twice", async () => {
    const { ctx } = await setup();
    const { exec, calls } = fake({ stdout: "not json at all" }, { stdout: envelope({ nope: true }) });
    await expect(generateSkillTurn(ctx, GLOBAL, { messages: [user("x")] }, { exec })).rejects.toMatchObject({ code: "skill-unavailable", message: expect.stringContaining("could not read") });
    expect(calls).toHaveLength(2);
  });

  it("explains a missing binary, a timeout, an abort and a sign-in problem", async () => {
    const { ctx } = await setup();
    const run = (o: { code?: number; stdout?: string; stderr?: string }) => generateSkillTurn(ctx, GLOBAL, { messages: [user("x")] }, { exec: fake(o).exec });
    await expect(run({ code: 127 })).rejects.toMatchObject({ code: "skill-unavailable", message: expect.stringContaining("not installed") });
    await expect(run({ code: 124 })).rejects.toMatchObject({ code: "skill-unavailable", message: expect.stringContaining("too long") });
    await expect(run({ code: 130 })).rejects.toMatchObject({ code: "skill-unavailable", message: "Stopped" });
    await expect(run({ code: 1, stdout: JSON.stringify({ is_error: true, result: "Not logged in · Please run /login" }) })).rejects.toMatchObject({ message: expect.stringContaining("claude auth login") });
    await expect(run({ code: 1, stderr: "boom happened" })).rejects.toMatchObject({ message: expect.stringContaining("boom happened") });
  });

  it("reports what is wrong with a draft instead of throwing", async () => {
    const { ctx } = await setup();
    const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const cases: [object, RegExp][] = [
      [{ ...GOOD, name: "bad name" }, /Invalid skill name/],
      [{ ...GOOD, name: "synced" }, /another tool manages|manages/],
      [{ ...GOOD, body: `token ${secret}` }, /secret/],
      [{ ...GOOD, body: "x".repeat(300 * 1024) }, /larger than/],
      [{ ...GOOD, description: "  " }, /description/],
    ];
    for (const [draft, pattern] of cases) {
      const res = await generateSkillTurn(ctx, GLOBAL, { messages: [user("x")] }, { exec: fake({ stdout: envelope({ reply: "r", draft }) }).exec });
      expect(res.draft?.problems.join(" ")).toMatch(pattern);
    }
  });

  it("says when the factory already has a skill of that name", async () => {
    const { ctx } = await setup();
    await createSkill(ctx, GLOBAL, GOOD);
    const res = await generateSkillTurn(ctx, GLOBAL, { messages: [user("x")] }, { exec: fake({ stdout: envelope({ reply: "r", draft: GOOD }) }).exec });
    expect(res.draft?.exists).toBe(true);
    expect(res.draft?.problems).toEqual([]);
  });

  it("refuses a conversation that is empty, too long, too big or does not end with the person", async () => {
    const { ctx } = await setup();
    const { exec, calls } = fake({ stdout: envelope({ reply: "r" }) });
    const run = (messages: { role: "user" | "assistant"; content: string }[]) => generateSkillTurn(ctx, GLOBAL, { messages }, { exec });
    await expect(run([])).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(run(Array.from({ length: MAX_MESSAGES + 1 }, (_, i) => user(`m${i}`)))).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(run([user("x"), { role: "assistant", content: "y" }])).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(run([user("   ")])).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(run([user("x".repeat(61 * 1024))])).rejects.toMatchObject({ code: "skill-invalid" });
    expect(calls).toHaveLength(0);
  });

  it("refuses an unknown project", async () => {
    const { ctx } = await setup();
    const { exec, calls } = fake({ stdout: envelope({ reply: "r" }) });
    await expect(generateSkillTurn(ctx, { kind: "project", project: "nope" }, { messages: [user("x")] }, { exec })).rejects.toBeInstanceOf(Error);
    expect(calls).toHaveLength(0);
  });
});

describe("skillDraftProblems", () => {
  it("is what createSkill throws, first problem first", async () => {
    const { ctx } = await setup();
    for (const input of [{ ...GOOD, name: "no way" }, { ...GOOD, description: "" }, { ...GOOD, body: "" }]) {
      const [first] = skillDraftProblems(input);
      await expect(createSkill(ctx, GLOBAL, input)).rejects.toMatchObject({ code: first?.code, message: first?.message });
    }
    expect(skillDraftProblems(GOOD)).toEqual([]);
  });
});

describe("the real captured claude output", () => {
  it("still parses (fixtures/claude-p-skill-draft.json)", async () => {
    const { ctx } = await setup();
    const stdout = await readFile(new URL("../../../fixtures/claude-p-skill-draft.json", import.meta.url), "utf8");
    const res = await generateSkillTurn(ctx, GLOBAL, { messages: [user("commit messages")] }, { exec: fake({ stdout }).exec });
    expect(res.draft?.problems).toEqual([]);
    expect(res.draft?.name).toMatch(/commit/);
  });
});

describe("runCommand input and abort", () => {
  it("writes input to the program's stdin", async () => {
    const res = await runCommand("cat", [], { input: "hello", timeoutMs: 5000 });
    expect(res).toMatchObject({ code: 0, stdout: "hello" });
  });

  it("ends the program when the signal aborts, even one that was already running", async () => {
    const ac = new AbortController();
    const started = Date.now();
    const pending = runCommand("sleep", ["30"], { signal: ac.signal, timeoutMs: 60_000 });
    setTimeout(() => ac.abort(), 50);
    expect(await pending).toMatchObject({ code: 130 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await runCommand("sleep", ["30"], { signal: AbortSignal.abort(), timeoutMs: 60_000 })).toMatchObject({ code: 130 });
  });
});

describe.skipIf(process.env.FACTORY_LIVE_CLAUDE !== "1")("live claude", () => {
  it("drafts a skill that passes the checks", async () => {
    const { ctx } = await setup();
    const res = await generateSkillTurn(ctx, GLOBAL, { messages: [user("A skill that writes conventional commit messages from a git diff")] });
    expect(res.draft).not.toBeNull();
    expect(res.draft?.problems).toEqual([]);
  }, 150_000);
});
