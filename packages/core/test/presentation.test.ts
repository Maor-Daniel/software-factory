import { spawn } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONFINE_SCRIPT,
  FactoryChatService,
  ClaudeLoginReader,
  DECK_SKILL,
  DEFAULT_AGENT_PROMPT,
  FactoryHome,
  addFileToEntry,
  createFolderReference,
  referenceFilePath,
  BackgroundRuns,
  PresentationService,
  SKILL_REQUIRED_FILES,
  buildChatArgs,
  checkPrompt,
  deckDir,
  getConversation,
  getDeck,
  hookSettings,
  kindOf,
  listSkillBackups,
  parseAsk,
  readAgentPrompt,
  resetAgentPrompt,
  restoreSkillBackup,
  saveAgentPrompt,
  saveDeckSkill,
  skillHealth,
  versionsOf,
  readDeckSkill,
  listConversations,
} from "../src";
import { answer, fakeClaude } from "./fake-claude";
import { cleanupTempDirs, eventually, tempDir } from "./helpers";

cleanupTempDirs();

const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });
const SKILL_MD = `---\nname: ${DECK_SKILL}\ndescription: Builds a client deck\n---\nBody\n`;

async function setup(opts: { skill?: "none" | "stub" | "full" } = {}) {
  const base = await tempDir("sf-pres-");
  const home = await FactoryHome.init(path.join(base, "home"));
  const globalDir = path.join(base, "claude", "skills");
  const skillDir = path.join(globalDir, DECK_SKILL);
  const mode = opts.skill ?? "full";
  if (mode !== "none") {
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"), SKILL_MD);
  }
  if (mode === "full") {
    for (const rel of SKILL_REQUIRED_FILES) {
      await mkdir(path.dirname(path.join(skillDir, rel)), { recursive: true });
      await writeFile(path.join(skillDir, rel), "x");
    }
  }
  const ctx = { home, globalDir };
  const fake = await fakeClaude(base);
  const login = new ClaudeLoginReader({ env: {}, cacheMs: 0, exec: async () => ({ code: 0, stdout: SIGNED_IN, stderr: "" }) });
  const chat = new FactoryChatService({ home, login, bin: fake.bin, env: fake.env, skills: ctx });
  const service = new PresentationService({ home, chat, skills: ctx });
  return { base, home, ctx, skillDir, fake, service, chat };
}

async function drain(run: { events: AsyncIterable<{ type: string }> }) {
  const out: Record<string, unknown>[] = [];
  for await (const e of run.events) out.push(e as unknown as Record<string, unknown>);
  return out;
}

const ASK_BLOCK = '```ask\n{"type":"approve","question":"Is the brand book right?","gate":"brand","preview":"brand-book.png"}\n```';

describe("parseAsk", () => {
  it("takes the last ask block out of the message and validates it", () => {
    const r = parseAsk(`Here is the book.\n\n${ASK_BLOCK}\n`);
    expect(r.text).toBe("Here is the book.");
    expect(r.ask).toEqual({ type: "approve", question: "Is the brand book right?", gate: "brand", preview: "brand-book.png" });
    expect(r.problem).toBeNull();
  });

  it("reads single, multi and text questions, with string or object options", () => {
    const single = parseAsk('```ask\n{"type":"single","question":"Scene?","options":["landscape",{"label":"city","description":"Dense"}]}\n```');
    expect(single.ask).toMatchObject({ type: "single", options: ["landscape", { label: "city", description: "Dense" }] });
    expect(parseAsk('```ask\n{"type":"multi","question":"Which?","options":["a","b"]}\n```').ask?.type).toBe("multi");
    expect(parseAsk('Say\n```ask\n{"type":"text","question":"What is the meeting called?"}\n```').ask?.type).toBe("text");
  });

  it("uses only the last block when there are several", () => {
    const r = parseAsk('```ask\n{"type":"text","question":"one"}\n```\nthen\n```ask\n{"type":"text","question":"two"}\n```');
    expect(r.ask).toMatchObject({ question: "two" });
  });

  it.each([
    ["broken JSON", "```ask\n{not json\n```"],
    ["an unknown type", '```ask\n{"type":"slider","question":"x"}\n```'],
    ["a single question with one option", '```ask\n{"type":"single","question":"x","options":["a"]}\n```'],
    ["an approve with no gate", '```ask\n{"type":"approve","question":"x"}\n```'],
  ])("falls back to plain text for %s", (_name, text) => {
    const r = parseAsk(text);
    expect(r.ask).toBeNull();
    expect(r.problem).not.toBeNull();
    expect(r.text).toBe(text);
  });

  it("leaves a message with no block alone, and ignores a block of another language", () => {
    expect(parseAsk("Just text")).toEqual({ text: "Just text", ask: null, problem: null });
    expect(parseAsk('```json\n{"type":"text","question":"x"}\n```').ask).toBeNull();
  });
});

describe("buildChatArgs for a worker", () => {
  it("passes the agent, folders, tools and hook, and keeps the prompt after --", () => {
    const args = buildChatArgs({
      prompt: "go",
      resume: null,
      tools: "read-only",
      instructions: "chat only",
      skill: DECK_SKILL,
      worker: { kind: "presentation", agent: "presentation-worker", agentsJson: "{}", cwd: "/d", addDirs: ["/skill"], tools: ["Read", "Bash"], allowedTools: ["Read", "Bash(node *)"], settingsJson: "{}" },
    });
    expect(args).toEqual(expect.arrayContaining(["--agents", "{}", "--agent", "presentation-worker", "--add-dir", "/skill", "--tools", "Read,Bash", "--allowedTools", "Read,Bash(node *)", "--settings", "{}"]));
    expect(args).not.toContain("WebSearch");
    expect(args.slice(-2)).toEqual(["--", `/${DECK_SKILL} go`]);
    // A variadic flag must be followed by another flag, or it would swallow the prompt.
    expect(args[args.indexOf("--allowedTools") + 2]).toBe("--permission-mode");
  });
});

describe("the confinement hook", () => {
  async function ask(call: object, deck: string, skill: string): Promise<{ code: number; stderr: string }> {
    const file = path.join(deck, "..", "confine.mjs");
    await writeFile(file, CONFINE_SCRIPT);
    return new Promise((resolve) => {
      const p = spawn("node", [file, deck, skill], { stdio: ["pipe", "ignore", "pipe"] });
      let stderr = "";
      p.stderr.on("data", (d) => (stderr += d));
      p.on("close", (code) => resolve({ code: code ?? -1, stderr }));
      p.stdin.end(JSON.stringify(call));
    });
  }

  async function folders() {
    const base = await tempDir("sf-confine-");
    const deck = path.join(base, "deck");
    const skill = path.join(base, "skill");
    await mkdir(deck, { recursive: true });
    await mkdir(skill, { recursive: true });
    await mkdir(path.join(base, "other"), { recursive: true });
    await symlink(path.join(base, "other"), path.join(deck, "link"));
    return { base, deck, skill };
  }

  it("lets Write and Edit touch the deck folder only, also through relative paths", async () => {
    const { base, deck, skill } = await folders();
    expect((await ask({ tool_name: "Write", tool_input: { file_path: path.join(deck, "a.html") } }, deck, skill)).code).toBe(0);
    expect((await ask({ tool_name: "Write", tool_input: { file_path: "drafts/new.html" } }, deck, skill)).code).toBe(0);
    for (const target of [path.join(skill, "SKILL.md"), path.join(base, "other", "x"), "../x", path.join(deck, "link", "x"), "/etc/passwd"]) {
      const r = await ask({ tool_name: "Edit", tool_input: { file_path: target } }, deck, skill);
      expect(r.code, target).toBe(2);
    }
  });

  it("lets Read, Glob and Grep look inside the deck and skill folders only", async () => {
    const { base, deck, skill } = await folders();
    const ok = [
      { tool_name: "Read", tool_input: { file_path: path.join(skill, "SKILL.md") } },
      { tool_name: "Read", tool_input: { file_path: "brand.json" } },
      { tool_name: "Glob", tool_input: { pattern: "**/*.html" } },
      { tool_name: "Grep", tool_input: { pattern: "x", path: skill } },
    ];
    for (const call of ok) expect((await ask(call, deck, skill)).code, JSON.stringify(call)).toBe(0);
    const bad = [
      { tool_name: "Read", tool_input: { file_path: "/etc/passwd" } },
      { tool_name: "Read", tool_input: { file_path: path.join(base, "other", "x") } },
      { tool_name: "Read", tool_input: { file_path: "../x" } },
      { tool_name: "Read", tool_input: { file_path: path.join(deck, "link", "x") } },
      { tool_name: "Glob", tool_input: { pattern: "*", path: path.join(base, "other") } },
      { tool_name: "Glob", tool_input: { pattern: "/etc/*" } },
      { tool_name: "Glob", tool_input: { pattern: "../../.ssh/*" } },
      { tool_name: "Glob", tool_input: { pattern: "**/../../x" } },
      { tool_name: "Glob", tool_input: { pattern: "~/.aws/*" } },
      { tool_name: "Glob", tool_input: { pattern: "{/etc/*,a}" } },
      { tool_name: "Glob", tool_input: { pattern: "{..,x}/{..,x}/.ssh/*" } },
      { tool_name: "Grep", tool_input: { pattern: "x", glob: "{..,x}/*" } },
      { tool_name: "Grep", tool_input: { pattern: "x", glob: "../../*" } },
      { tool_name: "Grep", tool_input: { pattern: "x", path: "/Users" } },
    ];
    for (const call of bad) expect((await ask(call, deck, skill)).code, JSON.stringify(call)).toBe(2);
  });

  it("lets a command name the deck and skill folders, and refuses other paths, .. and ~", async () => {
    const { base, deck, skill } = await folders();
    const ok = [
      `python3 -I ${skill}/scripts/new_project.py ${deck} --client x`,
      `sh ${skill}/verify/run_all.sh final/deck.html brand.json "a,b"`,
      "node /usr/local/bin/x.mjs https://example.com/a/b",
      "python3 -I sources/build_deck.py > /dev/null",
    ];
    for (const cmd of ok) expect((await ask({ tool_name: "Bash", tool_input: { command: cmd } }, deck, skill)).code, cmd).toBe(0);
    const bad = [`cat ${base}/other/secret`, "cat ../secret", "cat ~/.ssh/id_rsa", "cat $HOME/x", "python3 -I x.py --out=/etc/hosts", `node -e "require('fs').readFileSync('/Users/x/.ssh/id')"`, `cat ${deck}/link/x`];
    for (const cmd of bad) expect((await ask({ tool_name: "Bash", tool_input: { command: cmd } }, deck, skill)).code, cmd).toBe(2);
  });

  it("refuses a call it cannot read, and builds settings that point at the script", async () => {
    const { deck, skill } = await folders();
    const file = path.join(deck, "..", "confine.mjs");
    await writeFile(file, CONFINE_SCRIPT);
    const code = await new Promise<number>((resolve) => {
      const p = spawn("node", [file, deck, skill], { stdio: ["pipe", "ignore", "ignore"] });
      p.on("close", (c) => resolve(c ?? -1));
      p.stdin.end("not json");
    });
    expect(code).toBe(2);
    const settings = JSON.parse(hookSettings("/h/it's/confine.mjs", "/d", "/s"));
    expect(settings.hooks.PreToolUse[0].matcher).toBe("Write|Edit|NotebookEdit|Read|Glob|Grep|Bash");
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe("node '/h/it'\\''s/confine.mjs' '/d' '/s'");
  });
});

describe("the worker prompt", () => {
  it("is seeded once, never overwritten by a later read, and passes the secret scan", async () => {
    const { home } = await setup();
    expect((await readAgentPrompt(home)).is_default).toBe(true);
    await saveAgentPrompt(home, `${DEFAULT_AGENT_PROMPT}\nAlways answer briefly.\n`);
    const again = await readAgentPrompt(home);
    expect(again.is_default).toBe(false);
    expect(again.content).toContain("Always answer briefly.");
    expect((await resetAgentPrompt(home)).is_default).toBe(true);
  });

  it("refuses an empty prompt and one with a secret, and warns when the ask rules are gone", async () => {
    const { home } = await setup();
    await expect(saveAgentPrompt(home, "  ")).rejects.toMatchObject({ code: "presentation-invalid" });
    await expect(saveAgentPrompt(home, `${DEFAULT_AGENT_PROMPT}\nANTHROPIC_API_KEY=sk-ant-abcdefghijklmnop1234\n`)).rejects.toMatchObject({ code: "presentation-blocked" });
    expect(checkPrompt(DEFAULT_AGENT_PROMPT)).toEqual({ ok: true, warnings: [] });
    const weak = checkPrompt("Make decks.");
    expect(weak.ok).toBe(false);
    expect(weak.warnings.length).toBeGreaterThanOrEqual(3);
    const saved = await saveAgentPrompt(home, "Make decks.");
    expect(saved.check.ok).toBe(false);
  });
});

describe("the deck skill", () => {
  it("reports missing files on an empty folder and on a stub, and none on a complete one", async () => {
    const none = await setup({ skill: "none" });
    expect(await skillHealth(none.ctx)).toMatchObject({ installed: false, complete: false });
    const stub = await setup({ skill: "stub" });
    const health = await skillHealth(stub.ctx);
    expect(health).toMatchObject({ installed: true, complete: false });
    expect(health.missing).toEqual([...SKILL_REQUIRED_FILES]);
    expect(await skillHealth((await setup()).ctx)).toMatchObject({ installed: true, complete: true, missing: [] });
  });

  it("backs up before each save, restores, and backs up the restore too", async () => {
    const { ctx, home, skillDir } = await setup();
    const edited = SKILL_MD.replace("Body", "Edited body");
    const first = await saveDeckSkill(ctx, edited, new Date("2026-01-01T10:00:00Z"));
    expect(await readFile(path.join(skillDir, "SKILL.md"), "utf8")).toBe(edited);
    expect((await listSkillBackups(home)).map((b) => b.id)).toEqual([first.backup]);
    await restoreSkillBackup(ctx, first.backup, new Date("2026-01-01T10:00:00Z"));
    expect(await readFile(path.join(skillDir, "SKILL.md"), "utf8")).toBe(SKILL_MD);
    expect(await listSkillBackups(home)).toHaveLength(2);
    expect((await readDeckSkill(ctx)).content).toBe(SKILL_MD);
  });

  it("refuses a SKILL.md that is invalid, renamed or holds a secret, and leaves the file and backups alone", async () => {
    const { ctx, home, skillDir } = await setup();
    await expect(saveDeckSkill(ctx, "no front matter")).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(saveDeckSkill(ctx, SKILL_MD.replace(`name: ${DECK_SKILL}`, "name: other"))).rejects.toMatchObject({ code: "skill-invalid" });
    await expect(saveDeckSkill(ctx, `${SKILL_MD}\nANTHROPIC_API_KEY=sk-ant-abcdefghijklmnop1234\n`)).rejects.toMatchObject({ code: "presentation-blocked" });
    expect(await readFile(path.join(skillDir, "SKILL.md"), "utf8")).toBe(SKILL_MD);
    expect(await listSkillBackups(home)).toEqual([]);
    await expect(restoreSkillBackup(ctx, "../../x")).rejects.toMatchObject({ code: "presentation-not-found" });
  });

  it("cannot be read when it is not installed", async () => {
    const { ctx } = await setup({ skill: "none" });
    await expect(readDeckSkill(ctx)).rejects.toMatchObject({ code: "presentation-skill-missing" });
  });
});

describe("deck files", () => {
  it("tells what a file is for and sorts versions numerically", () => {
    expect(kindOf("final/deck.html")).toBe("deck");
    expect(kindOf("drafts/deck-v2.3.html")).toBe("draft");
    expect(kindOf("out/brand-book.png")).toBe("brand-book");
    expect(kindOf("verify/sheet.png")).toBe("contact-sheet");
    expect(kindOf("assets/logo.svg")).toBe("image");
    expect(kindOf("sources/build_deck.py")).toBeNull();
    const f = (p: string) => ({ path: p, kind: "draft" as const, bytes: 1, modified: "" });
    expect(versionsOf([f("drafts/deck-v2.10.html"), f("drafts/deck-v2.2.html"), f("drafts/deck-v2.0.html")])).toEqual(["drafts/deck-v2.0.html", "drafts/deck-v2.2.html", "drafts/deck-v2.10.html"]);
  });
});

describe("PresentationService", () => {
  it("will not start a deck when the skill is not installed", async () => {
    const { service } = await setup({ skill: "none" });
    await expect(service.create({ company: "Acme" })).rejects.toMatchObject({ code: "presentation-skill-missing" });
  });

  it("runs the first turn as the worker in the deck folder, with the form's answers and the skill, and ends with the question", async () => {
    const { service, fake, home, skillDir } = await setup();
    const deck = await service.create({ company: "Acme Ltd", website: "https://acme.example", meeting: "Kickoff", date: "2026-12-01", language: "en" });
    expect(deck.slug).toMatch(/^acme-ltd-[0-9a-f]{6}$/);
    await fake.say(answer(`I measured the site.\n\n${ASK_BLOCK}`, "sess-9"));
    const run = await service.turn(deck.id, { prompt: "" });
    const events = await drain(run);

    const [call] = await fake.calls();
    expect(await realpathOf(call?.cwd ?? "")).toBe(await realpathOf(deckDir(home, deck.slug)));
    const args = call?.args ?? [];
    expect(args).toEqual(expect.arrayContaining(["--agent", "presentation-worker", "--add-dir", skillDir]));
    expect(args.at(-1)).toContain(`/${DECK_SKILL} New deck.`);
    expect(args.at(-1)).toContain("Company: Acme Ltd");
    expect(args.at(-1)).toContain("Website: https://acme.example");
    expect(args.at(-1)).toContain("Deck language: English");
    expect(args).not.toContain("--append-system-prompt");
    const agents = JSON.parse(args[args.indexOf("--agents") + 1] ?? "{}");
    expect(agents["presentation-worker"].prompt).toBe(DEFAULT_AGENT_PROMPT);
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Write,Edit,WebFetch,Bash");

    const ask = events.find((e) => e.type === "ask");
    expect(ask).toMatchObject({ ask: { type: "approve", gate: "brand" } });
    expect(events.at(-1)).toMatchObject({ type: "deck", state: { stage: "brand" } });

    const got = await service.get(deck.id);
    expect(got.deck.conversation).not.toBeNull();
    expect(got.messages.at(-1)).toMatchObject({ role: "assistant", text: "I measured the site.", ask: { type: "approve" } });
    expect((await getConversation(home, got.deck.conversation as string)).kind).toBe("presentation");
    // The worker's conversation stays out of the chat list's kind.
    expect((await listConversations(home)).map((c) => c.kind)).toEqual(["presentation"]);
  });

  it("tells the worker once about chosen documents, and drops a copy that went stale into a secret", async () => {
    const { service, fake, home } = await setup();
    const ref = await createFolderReference(home, { title: "Research", tags: "", note: "" });
    await addFileToEntry(home, ref.id, "sizing.md", Buffer.from("# Sizing"));
    const deck = await service.create({ company: "Acme" });
    await fake.say(answer("first", "sess-1"));
    await drain(await service.turn(deck.id, {}));
    await service.saveDocuments(deck.id, [{ ref: ref.id, path: "sizing.md" }]);
    await fake.say(answer("read them", "sess-1"), 2);
    await drain(await service.turn(deck.id, { prompt: "go on" }));
    await fake.say(answer("again", "sess-1"), 3);
    await drain(await service.turn(deck.id, { prompt: "next" }));
    await writeFile(path.join(referenceFilePath(home, ref.id), "sizing.md"), "API_KEY=abcdefghijklmnop123456");
    await fake.say(answer("once more", "sess-1"), 4);
    await drain(await service.turn(deck.id, { prompt: "after edit" }));
    await fake.say(answer("last", "sess-1"), 5);
    await drain(await service.turn(deck.id, { prompt: "final" }));

    const prompts = (await fake.calls()).map((c) => c.args.at(-1) ?? "");
    expect(prompts[1]).toContain("sources/documents/");
    expect(prompts[2]).not.toContain("sources/documents/");
    expect(prompts[3]).toContain("sources/documents/");
    expect(prompts[4]).not.toContain("sources/documents/");
    expect((await getDeck(home, deck.id)).documents).toEqual([]);
  });

  it("records an approval, moves the stage on, and resumes the same session", async () => {
    const { service, fake, home } = await setup();
    const deck = await service.create({ company: "Acme" });
    await fake.say(answer("first", "sess-1"));
    await drain(await service.turn(deck.id, {}));
    await fake.say(answer("template built", "sess-1"), 2);
    const second = await drain(await service.turn(deck.id, { approve: "brand" }));
    expect(second.at(-1)).toMatchObject({ state: { stage: "template" } });
    const calls = await fake.calls();
    expect(calls[1]?.args).toEqual(expect.arrayContaining(["--resume", "sess-1"]));
    expect(calls[1]?.args.at(-1)).toBe("Approved: the brand book. Go on.");
    expect(calls[1]?.args.at(-1)).not.toContain(`/${DECK_SKILL}`);
    expect(await getDeck(home, deck.id)).toMatchObject({ brand_approved: true, template_approved: false });

    await fake.say(answer("round", "sess-1"), 3);
    await drain(await service.turn(deck.id, { approve: "template", prompt: "Start with the team slide" }));
    expect((await calls3(fake)).at(-1)).toBe("Approved: the template. Start with the team slide");
    expect((await service.get(deck.id)).state.stage).toBe("content");
  });

  it("refuses an approval with nothing to approve, a template before the brand, and empty answers", async () => {
    const { service, fake } = await setup();
    const deck = await service.create({ company: "Acme" });
    await expect(service.turn(deck.id, { approve: "brand" })).rejects.toMatchObject({ code: "presentation-invalid" });
    await fake.say(answer("first", "s"));
    await drain(await service.turn(deck.id, {}));
    await expect(service.turn(deck.id, { approve: "template" })).rejects.toMatchObject({ code: "presentation-invalid" });
    await expect(service.turn(deck.id, { prompt: "  " })).rejects.toMatchObject({ code: "chat-invalid" });
    await expect(service.turn(deck.id, { changes: "brand", prompt: "" })).rejects.toMatchObject({ code: "chat-invalid" });
    await fake.say(answer("ok", "s"), 2);
    await drain(await service.turn(deck.id, { changes: "brand", prompt: "Use the darker blue" }));
    expect((await calls3(fake)).at(-1)).toBe("Changes needed to the brand book: Use the darker blue");
  });

  it("falls back to no question when the worker's block is malformed, and sends no ask after an error", async () => {
    const { service, fake } = await setup();
    const deck = await service.create({ company: "Acme" });
    await fake.say(answer("Pick:\n```ask\n{oops\n```", "s"));
    const events = await drain(await service.turn(deck.id, {}));
    expect(events.some((e) => e.type === "ask")).toBe(false);
    const got = await service.get(deck.id);
    expect(got.messages.at(-1)).toMatchObject({ ask: null });
    expect(got.messages.at(-1)?.text).toContain("{oops");
  });

  it("lets only one of two simultaneous first turns start, and frees the deck after a refused turn", async () => {
    const { service, fake } = await setup();
    const deck = await service.create({ company: "Acme" });
    await fake.say(answer("first", "s"));
    const settled = await Promise.allSettled([service.turn(deck.id, {}), service.turn(deck.id, {})]);
    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = settled.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: "chat-busy" });
    await drain((settled.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof service.turn>>>).value);
    await expect(service.turn(deck.id, { approve: "template" })).rejects.toMatchObject({ code: "presentation-invalid" });
    await fake.say(answer("second", "s"));
    await drain(await service.turn(deck.id, { prompt: "go on" }));
  });

  it("keeps one turn at a time, and removes the deck folder and conversation", async () => {
    const { service, fake, home } = await setup();
    const deck = await service.create({ company: "Acme" });
    await fake.say(answer("first", "s"));
    const run = await service.turn(deck.id, {});
    await expect(service.turn(deck.id, { prompt: "again" })).rejects.toMatchObject({ code: "chat-busy" });
    await drain(run);
    const conv = (await service.get(deck.id)).deck.conversation as string;
    await service.remove(deck.id);
    await expect(getDeck(home, deck.id)).rejects.toMatchObject({ code: "presentation-not-found" });
    await expect(getConversation(home, conv)).rejects.toMatchObject({ code: "chat-not-found" });
    expect(await realpathOf(deckDir(home, deck.slug))).toBe(deckDir(home, deck.slug));
  });

  it("keeps working when nobody watches, shows it in get() and the list, and lets a late viewer see the whole turn", async () => {
    const { service, fake } = await setup();
    const deck = await service.create({ company: "Acme" });
    await fake.say(answer("Done thinking", "s"));
    await writeFile(path.join(fake.dir, "slow"), "");
    const run = await service.turn(deck.id, {});
    run.close();
    // Nobody is watching, and the turn is still there.
    expect((await service.get(deck.id)).state.working).toMatchObject({ activity: null });
    expect(Object.keys(service.workingNow())).toEqual([deck.id]);
    await expect(service.turn(deck.id, { prompt: "again" })).rejects.toMatchObject({ code: "chat-busy" });
    await expect(service.remove(deck.id)).rejects.toMatchObject({ code: "chat-busy" });
    const late = service.watch(deck.id);
    expect(late).not.toBeNull();
    expect(service.stop(deck.id)).toBe(true);
    const events = await drain({ events: late as AsyncIterable<{ type: string }> });
    expect(events[0]).toMatchObject({ type: "session" });
    expect(events.at(-1)).toMatchObject({ type: "deck", state: { working: null } });
    expect((await service.get(deck.id)).state.working).toBeNull();
    expect(service.workingNow()).toEqual({});
    expect(service.watch(deck.id)).toBeNull();
    expect(service.stop(deck.id)).toBe(false);
  });

  it("stopAll ends the turns that run, so the process does not outlive the server", async () => {
    const { service, fake } = await setup();
    const deck = await service.create({ company: "Acme" });
    await writeFile(path.join(fake.dir, "slow"), "");
    const run = await service.turn(deck.id, {});
    const pid = await eventually(async () => Number((await readFile(path.join(fake.dir, "pid"), "utf8")).trim()) || null, "the worker to write its pid");
    expect(() => process.kill(pid, 0)).not.toThrow();
    service.stopAll();
    await drain(run);
    await eventually(() => {
      try {
        process.kill(pid, 0);
        return null;
      } catch {
        return true;
      }
    }, "the worker process to end");
    expect(() => process.kill(pid, 0)).toThrow();
    expect(service.workingNow()).toEqual({});
  });

  it("will not let the chat page continue a worker conversation", async () => {
    const { service, fake, chat } = await setup();
    const deck = await service.create({ company: "Acme" });
    await fake.say(answer("first", "s"));
    await drain(await service.turn(deck.id, {}));
    const conversation = (await service.get(deck.id)).deck.conversation as string;
    await expect(chat.send({ conversation, prompt: "hi" })).rejects.toMatchObject({ code: "chat-invalid" });
  });
});

describe("BackgroundRuns", () => {
  /** A source the test feeds by hand, and ends by hand. */
  function manual() {
    const queue: (string | null)[] = [];
    let wake: (() => void) | null = null;
    const push = (v: string | null) => {
      queue.push(v);
      wake?.();
    };
    async function* source(): AsyncGenerator<string> {
      for (;;) {
        const next = queue.shift();
        if (next === null) return;
        if (next !== undefined) {
          yield next;
          continue;
        }
        await new Promise<void>((r) => (wake = r));
      }
    }
    return { source: source(), push };
  }
  const read = async (it: AsyncIterable<string>) => {
    const out: string[] = [];
    for await (const e of it) out.push(e);
    return out;
  };

  it("keeps running when its only viewer leaves, and a late viewer gets what happened and then what happens", async () => {
    const runs = new BackgroundRuns<string>();
    const m = manual();
    runs.start("a", m.source, () => m.push(null));
    const first = runs.subscribe("a");
    m.push("one");
    await new Promise((r) => setTimeout(r, 5));
    first?.close();
    expect(runs.has("a")).toBe(true);
    m.push("two");
    const late = runs.subscribe("a");
    m.push("three");
    m.push(null);
    expect(await read(late as AsyncIterable<string>)).toEqual(["one", "two", "three"]);
    expect(runs.has("a")).toBe(false);
    expect(runs.subscribe("a")).toBeNull();
  });

  it("merges neighbours, caps the buffer, tracks the activity, and refuses a second run for an id", async () => {
    const runs = new BackgroundRuns<string>({ merge: (p, n) => (p.startsWith("t") && n.startsWith("t") ? p + n : null), describe: (e) => (e.startsWith("tool:") ? e : e === "idle" ? null : undefined), limit: 3 });
    const m = manual();
    runs.start("a", m.source, () => m.push(null));
    expect(() => runs.start("a", manual().source, () => undefined)).toThrow();
    for (const e of ["t1", "t2", "tool:Read", "x", "y", "z"]) m.push(e);
    await new Promise((r) => setTimeout(r, 5));
    expect(runs.info("a")?.activity).toBe("tool:Read");
    m.push("idle");
    await new Promise((r) => setTimeout(r, 5));
    expect(runs.info("a")?.activity).toBeNull();
    const late = runs.subscribe("a");
    m.push(null);
    expect(await read(late as AsyncIterable<string>)).toEqual(["y", "z", "idle"]);
  });

  it("ends a run with abort and abortAll, and tells every viewer", async () => {
    const runs = new BackgroundRuns<string>();
    const a = manual();
    const b = manual();
    runs.start("a", a.source, () => a.push(null));
    runs.start("b", b.source, () => b.push(null));
    const watching = read(runs.subscribe("a") as AsyncIterable<string>);
    expect(runs.abort("a")).toBe(true);
    expect(await watching).toEqual([]);
    expect(runs.abort("a")).toBe(false);
    runs.abortAll();
    await new Promise((r) => setTimeout(r, 5));
    expect(runs.ids()).toEqual([]);
  });
});

async function calls3(fake: { calls: () => Promise<{ args: string[] }[]> }): Promise<string[]> {
  return (await fake.calls()).map((c) => c.args.at(-1) ?? "");
}

async function realpathOf(p: string): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  return realpath(p).catch(() => p);
}
