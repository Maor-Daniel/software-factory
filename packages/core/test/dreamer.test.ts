import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FactoryChatService,
  ClaudeLoginReader,
  DEFAULT_DREAMER_PROMPT,
  DREAM_TOPICS,
  DreamerService,
  FactoryError,
  FactoryHome,
  NOT_SURE_PHRASE,
  type DreamMeta,
  type DreamPipeline,
  applyDream,
  buildChatArgs,
  checkDreamerPrompt,
  createDreamRecord,
  deleteDreamRecord,
  draftIdea,
  getConversation,
  getDream,
  listConversations,
  listDreams,
  parseDream,
  readDreamerPrompt,
  readMessages,
  resetDreamerPrompt,
  saveDream,
  saveDreamerPrompt,
  stateBlock,
  withoutState,
} from "../src";
import { answer, fakeClaude } from "./fake-claude";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });

class FakePipeline {
  created: { project: string; title: string; idea: string }[] = [];
  started: string[] = [];
  createError: Error | null = null;
  startError: Error | null = null;
  async create(input: { project: string; title: string; idea: string }) {
    if (this.createError) throw this.createError;
    this.created.push(input);
    return { item: { id: "w-0000abcd" } };
  }
  async start(id: string) {
    if (this.startError) throw this.startError;
    this.started.push(id);
    return {};
  }
}

async function setup() {
  const base = await tempDir("sf-dream-");
  const home = await FactoryHome.init(path.join(base, "home"));
  const fake = await fakeClaude(base);
  const login = new ClaudeLoginReader({ env: {}, cacheMs: 0, exec: async () => ({ code: 0, stdout: SIGNED_IN, stderr: "" }) });
  const chat = new FactoryChatService({ home, login, bin: fake.bin, env: fake.env });
  const pipeline = new FakePipeline();
  const service = new DreamerService({ home, chat, pipeline: pipeline as unknown as DreamPipeline });
  return { base, home, fake, chat, pipeline, service };
}

async function drain(run: { events: AsyncGenerator<{ type: string }> }) {
  const out: Record<string, unknown>[] = [];
  for await (const e of run.events) out.push(e as unknown as Record<string, unknown>);
  return out;
}

const block = (name: string, body: unknown) => `\`\`\`${name}\n${JSON.stringify(body)}\n\`\`\``;
const ASK = { type: "single", question: "Who would use it?", options: ["My team", "Customers"], allowOther: true };

async function blank(): Promise<{ home: FactoryHome; dream: DreamMeta }> {
  const base = await tempDir("sf-dream-meta-");
  const home = await FactoryHome.init(path.join(base, "home"));
  return { home, dream: await createDreamRecord(home, "11111111-1111-1111-1111-111111111111") };
}

describe("parseDream", () => {
  it("takes both blocks out of the message", () => {
    const r = parseDream(`Got it.\n\n${block("dream", { topic: "users", coverage: { problem: "covered" } })}\n\n${block("ask", ASK)}\n`);
    expect(r.text).toBe("Got it.");
    expect(r.ask).toEqual(ASK);
    expect(r.update).toEqual({ topic: "users", coverage: { problem: "covered" } });
    expect(r.problem).toBeNull();
  });

  it("shows the message whole and keeps no update when the dream block is not JSON", () => {
    const r = parseDream("Hello\n```dream\n{oops\n```");
    expect(r.update).toBeNull();
    expect(r.problem).toMatch(/not valid JSON/);
    expect(r.text).toBe("Hello");
  });

  it("rejects a dream block of the wrong shape", () => {
    const r = parseDream(`Hi\n${block("dream", { ready: "yes" })}`);
    expect(r.update).toBeNull();
    expect(r.problem).toMatch(/expected shape/);
  });

  it("is plain text with no block at all", () => {
    expect(parseDream("Just words")).toEqual({ text: "Just words", ask: null, update: null, problem: null });
  });

  it("drops an approval question, which means nothing here", () => {
    const r = parseDream(block("ask", { type: "approve", question: "ok?", gate: "brand" }));
    expect(r.ask).toBeNull();
    expect(r.problem).toMatch(/approval/);
  });

  it("clips long fields instead of refusing the update", () => {
    const r = parseDream(block("dream", { brief: { title: "x".repeat(500), open_questions: Array.from({ length: 20 }, (_, i) => `q${i}`) } }));
    expect(r.update?.brief?.title).toHaveLength(120);
    expect(r.update?.brief?.open_questions).toHaveLength(8);
  });
});

describe("applyDream", () => {
  it("takes a plain update: coverage, brief fields and the asked topic", async () => {
    const { dream } = await blank();
    const parsed = parseDream(`${block("dream", { topic: "users", coverage: { problem: "covered" }, brief: { title: "Invoice triage", problem: "Sorted by hand" } })}\n${block("ask", ASK)}`);
    const r = applyDream(dream, parsed);
    expect(r.dream.coverage.problem).toBe("covered");
    expect(r.dream.brief.problem).toBe("Sorted by hand");
    expect(r.dream.title).toBe("Invoice triage");
    expect(r.dream.asked).toEqual(["problem", "users"]);
    expect(r.ask).toEqual(ASK);
    expect(r.notes).toEqual([]);
  });

  it("drops unknown topics and states", async () => {
    const { dream } = await blank();
    const r = applyDream(dream, parseDream(block("dream", { topic: "budget", coverage: { budget: "covered", users: "maybe" } })));
    expect(r.dream.coverage).toEqual(dream.coverage);
    expect(r.notes.length).toBe(3);
  });

  it("will not mark a topic covered that was never asked and has nothing written down", async () => {
    const { dream } = await blank();
    const r = applyDream(dream, parseDream(block("dream", { coverage: { scale: "covered" } })));
    expect(r.dream.coverage.scale).toBe("open");
    // The person may volunteer it: then the brief holds it and it counts.
    const volunteered = applyDream(dream, parseDream(block("dream", { coverage: { scale: "covered" }, brief: { scale: "200 people" } })));
    expect(volunteered.dream.coverage.scale).toBe("covered");
  });

  it("is not ready while a topic is open, and a ready dream has no question", async () => {
    const { dream } = await blank();
    const open = applyDream(dream, parseDream(block("dream", { ready: true })));
    expect(open.dream.ready).toBe(false);
    expect(open.notes.join()).toMatch(/still open/);

    const all = Object.fromEntries(DREAM_TOPICS.map((t) => [t, "assumed"]));
    const ready = applyDream(dream, parseDream(`${block("dream", { topic: "users", coverage: { ...all, users: "open" }, ready: true })}\n${block("ask", ASK)}`));
    expect(ready.dream.ready).toBe(false);
    expect(ready.ask).toEqual(ASK);
    const done = applyDream(dream, parseDream(`${block("dream", { coverage: all, ready: true })}\n${block("ask", ASK)}`));
    expect(done.dream.ready).toBe(true);
    expect(done.ask).toBeNull();
  });

  it("drops a question on a topic that is already covered, unless the update reopens it", async () => {
    const { dream } = await blank();
    const covered = { ...dream, coverage: { ...dream.coverage, users: "covered" as const }, brief: { ...dream.brief, users: "my team" } };
    const repeat = applyDream(covered, parseDream(`${block("dream", { topic: "users" })}\n${block("ask", ASK)}`));
    expect(repeat.ask).toBeNull();
    const reopened = applyDream(covered, parseDream(`${block("dream", { topic: "users", coverage: { users: "open" } })}\n${block("ask", ASK)}`));
    expect(reopened.ask).toEqual(ASK);
  });

  it("takes a verdict only with reasons, and keeps the earlier read on a bad one", async () => {
    const { dream } = await blank();
    const good = applyDream(dream, parseDream(block("dream", { feasibility: { verdict: "feasible-with-conditions", reasons: ["APIs exist"], risks: [], assumptions: [], next_checks: ["Ask IT"] } })));
    expect(good.dream.feasibility?.verdict).toBe("feasible-with-conditions");
    const bad = applyDream(good.dream, parseDream(block("dream", { feasibility: { verdict: "feasible", reasons: [], risks: [], assumptions: [], next_checks: [] } })));
    expect(bad.dream.feasibility?.verdict).toBe("feasible-with-conditions");
    expect(bad.notes.join()).toMatch(/no reasons/);
    const cleared = applyDream(good.dream, parseDream(block("dream", { feasibility: null })));
    expect(cleared.dream.feasibility).toBeNull();
  });

  it("keeps the earlier state when there is no usable block", async () => {
    const { dream } = await blank();
    expect(applyDream(dream, parseDream("```dream\n{oops\n```")).dream).toEqual(dream);
  });
});

describe("dream store", () => {
  it("creates, reads, lists, and deletes", async () => {
    const { home, dream } = await blank();
    expect(await getDream(home, dream.id)).toEqual(dream);
    expect((await listDreams(home)).map((d) => d.id)).toEqual([dream.id]);
    await deleteDreamRecord(home, dream.id);
    await expect(getDream(home, dream.id)).rejects.toMatchObject({ code: "dream-not-found" });
  });

  it("refuses ids that are not ids", async () => {
    const { home } = await blank();
    for (const id of ["../x", "nope", ""]) await expect(getDream(home, id)).rejects.toMatchObject({ code: "dream-not-found" });
  });

  it("leaves a damaged record out of the list and says so when asked for it", async () => {
    const { home, dream } = await blank();
    const other = await createDreamRecord(home, "22222222-2222-2222-2222-222222222222");
    await writeFile(home.resolve(".local", "dreamer", "meta", `${other.id}.json`), "{broken");
    expect((await listDreams(home)).map((d) => d.id)).toEqual([dream.id]);
    await expect(getDream(home, other.id)).rejects.toMatchObject({ code: "dream-not-found" });
  });

  it("is kept under .local, which is never exported", async () => {
    const { home, dream } = await blank();
    await saveDream(home, dream);
    expect(await readFile(home.resolve(".local", "dreamer", "meta", `${dream.id}.json`), "utf8")).toContain(dream.id);
  });
});

describe("worker args", () => {
  const worker = { kind: "dreamer" as const, agent: "dreamer", agentsJson: "{}", cwd: "/x", tools: ["WebSearch", "WebFetch"], allowedTools: ["WebSearch", "WebFetch"], skipInstructions: true };
  const args = buildChatArgs({ prompt: "hi", resume: null, tools: "none", instructions: "", worker });

  it("allows only the web, with no settings hook and no extra folders", () => {
    expect(args[args.indexOf("--tools") + 1]).toBe("WebSearch,WebFetch");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("WebSearch,WebFetch");
    expect(args).not.toContain("--settings");
    expect(args).not.toContain("--add-dir");
    const joined = args.join(" ");
    for (const tool of ["Write", "Edit", "Bash", "Read"]) expect(joined).not.toMatch(new RegExp(`\\b${tool}\\b`));
  });

  it("still passes a hook and folders for a worker that has them", () => {
    const withHook = buildChatArgs({ prompt: "hi", resume: null, tools: "none", instructions: "", worker: { ...worker, settingsJson: '{"hooks":{}}', addDirs: ["/skill"] } });
    expect(withHook).toContain("--settings");
    expect(withHook[withHook.indexOf("--add-dir") + 1]).toBe("/skill");
  });
});

describe("the agent prompt", () => {
  it("is seeded once, can be edited, and can be reset", async () => {
    const { home } = await setup();
    expect((await readDreamerPrompt(home)).content).toBe(DEFAULT_DREAMER_PROMPT);
    const saved = await saveDreamerPrompt(home, `${DEFAULT_DREAMER_PROMPT}\nExtra.`);
    expect(saved.is_default).toBe(false);
    expect((await resetDreamerPrompt(home)).is_default).toBe(true);
  });

  it("is checked: the default is clean and a bare prompt is warned about", () => {
    expect(checkDreamerPrompt(DEFAULT_DREAMER_PROMPT)).toEqual({ ok: true, warnings: [] });
    const bare = checkDreamerPrompt("Be nice.");
    expect(bare.ok).toBe(false);
    expect(bare.warnings.join(" ")).toMatch(/ask block/);
    expect(bare.warnings.join(" ")).toMatch(/dream block/);
  });

  it("refuses an empty prompt and one with a secret", async () => {
    const { home } = await setup();
    await expect(saveDreamerPrompt(home, "  ")).rejects.toMatchObject({ code: "dream-invalid" });
    await expect(saveDreamerPrompt(home, "key AKIAIOSFODNN7EXAMPLE")).rejects.toMatchObject({ code: "dream-blocked" });
  });
});

describe("DreamerService", () => {
  it("opens with a question and chips and makes no claude call", async () => {
    const { service, fake, home } = await setup();
    const view = await service.create();
    expect(await fake.calls()).toEqual([]);
    expect(view.messages).toHaveLength(1);
    expect(view.messages[0]?.role).toBe("assistant");
    expect(view.messages[0]?.ask).toMatchObject({ type: "single", allowOther: true });
    expect((view.messages[0]?.ask as { options: unknown[] }).options.length).toBe(3);
    // It survives a reload: it is a real stored message.
    expect((await service.get(view.dream.id)).messages).toEqual(view.messages);
    expect(await readMessages(home, view.dream.conversation)).toHaveLength(1);
  });

  it("keeps dreams out of the chat list but in the conversation store as their own kind", async () => {
    const { service, home } = await setup();
    const { dream } = await service.create();
    expect((await getConversation(home, dream.conversation)).kind).toBe("dreamer");
    expect((await listConversations(home)).filter((m) => (m.kind ?? "chat") === "chat")).toEqual([]);
  });

  it("records a turn: both messages, the state block hidden from the person, then ask and dream events", async () => {
    const { service, fake } = await setup();
    const { dream } = await service.create();
    await fake.say(answer(`Nice. Who would use it?\n\n${block("dream", { topic: "users", coverage: { problem: "covered" }, brief: { title: "Invoice triage", problem: "Sorted by hand" } })}\n\n${block("ask", ASK)}`, "sess-d"));
    const run = await service.turn(dream.id, { prompt: "Finance sorts invoices by hand" });
    const events = await drain(run);
    const kinds = events.map((e) => e.type);
    expect(kinds.slice(-2)).toEqual(["ask", "dream"]);
    expect(events.find((e) => e.type === "ask")).toMatchObject({ ask: ASK });
    const after = (events.at(-1) as { dream: DreamMeta }).dream;
    expect(after.title).toBe("Invoice triage");
    expect(after.coverage.problem).toBe("covered");
    expect(after.asked).toEqual(["problem", "users"]);
    expect(await getDream(service["opts"].home, dream.id)).toEqual(after);

    const view = await service.get(dream.id);
    expect(view.messages.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
    expect(view.messages[1]?.text).toBe("Finance sorts invoices by hand");
    expect(view.messages[2]?.text).toBe("Nice. Who would use it?");
    expect(view.messages[2]?.ask).toEqual(ASK);

    // The worker was told the checklist, and had only the web.
    const [call] = await fake.calls();
    const prompt = call?.args.at(-1) ?? "";
    expect(prompt).toContain("[dreamer-state]");
    expect(prompt).toContain("problem=open");
    expect(call?.args[call.args.indexOf("--tools") + 1]).toBe("WebSearch,WebFetch");
    expect(call?.args).not.toContain("--settings");
    expect(call?.cwd).toContain(path.join(".local", "dreamer", "cwd"));
  });

  it("keeps the earlier state when a turn fails", async () => {
    const { service, fake } = await setup();
    const { dream } = await service.create();
    await writeFile(path.join(fake.dir, "exit"), "1");
    await fake.say([{ type: "system", subtype: "init", session_id: "s" }]);
    const events = await drain(await service.turn(dream.id, { prompt: "hello" }));
    expect(events.some((e) => e.type === "error")).toBe(true);
    const after = (events.at(-1) as { dream: DreamMeta }).dream;
    expect({ ...after, updated_at: "" }).toEqual({ ...dream, updated_at: "" });
    expect(events.some((e) => e.type === "ask")).toBe(false);
  });

  it("keeps the earlier state and shows the text when the dream block is bad", async () => {
    const { service, fake } = await setup();
    const { dream } = await service.create();
    await fake.say(answer("Words only.\n```dream\n{oops\n```", "s"));
    const events = await drain(await service.turn(dream.id, { prompt: "hello" }));
    const last = events.at(-1) as { dream: DreamMeta; problem: string | null };
    expect(last.problem).toMatch(/not valid JSON/);
    expect(last.dream.coverage).toEqual(dream.coverage);
    // Until the worker names the idea, the first thing the person said does.
    expect(last.dream.title).toBe("hello");
  });

  it("refuses a second turn while one runs, and an empty one", async () => {
    const { service, fake } = await setup();
    const { dream } = await service.create();
    await expect(service.turn(dream.id, { prompt: "  " })).rejects.toMatchObject({ code: "chat-invalid" });
    await fake.say(answer("one", "s"));
    const run = await service.turn(dream.id, { prompt: "first" });
    await expect(service.turn(dream.id, { prompt: "second" })).rejects.toMatchObject({ code: "chat-busy" });
    await expect(service.remove(dream.id)).rejects.toMatchObject({ code: "chat-busy" });
    await drain(run);
    // Free again once it has ended.
    await drain(await service.turn(dream.id, { prompt: "second" }));
  });

  it("turns Not sure into an assumed topic through the worker's own reply", async () => {
    const { service, fake } = await setup();
    const { dream } = await service.create();
    await fake.say(answer(`I'll assume your own team.\n${block("dream", { topic: "scale", coverage: { users: "assumed" }, brief: { users: "The finance team (assumed)" } })}\n${block("ask", { ...ASK, question: "How many people?" })}`, "s"));
    const events = await drain(await service.turn(dream.id, { prompt: NOT_SURE_PHRASE }));
    const after = (events.at(-1) as { dream: DreamMeta }).dream;
    expect(after.coverage.users).toBe("assumed");
    const [call] = await fake.calls();
    expect(call?.args.at(-1)).toContain(NOT_SURE_PHRASE);
  });

  it("lets the person edit the brief, and tells the worker next turn", async () => {
    const { service, fake } = await setup();
    const { dream } = await service.create();
    const view = await service.saveBrief(dream.id, { ...dream.brief, title: "My idea", summary: "Triage invoices" });
    expect(view.dream.title).toBe("My idea");
    await expect(service.saveBrief(dream.id, { nope: 1 })).rejects.toMatchObject({ code: "dream-invalid" });
    await drain(await service.turn(dream.id, { prompt: "go on" }));
    const [call] = await fake.calls();
    expect(call?.args.at(-1)).toContain("Triage invoices");
  });

  it("tells the worker to catch up only after a reply that ended without its dream block", async () => {
    const { service, fake } = await setup();
    const { dream } = await service.create();
    const note = /cut off before its dream block/;

    await fake.say(answer("Half an answer, no block", "s1"));
    await drain(await service.turn(dream.id, { prompt: "first" }));
    await fake.say(answer(`Fine.\n${block("dream", { topic: "users", coverage: { problem: "covered" }, brief: { problem: "Sorted by hand" } })}\n${block("ask", ASK)}`, "s1"));
    await drain(await service.turn(dream.id, { prompt: "second" }));
    await fake.say(answer("Next.", "s1"));
    await drain(await service.turn(dream.id, { prompt: "third" }));

    const prompts = (await fake.calls()).map((c) => c.args.at(-1) ?? "");
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).not.toMatch(note);
    expect(prompts[1]).toMatch(note);
    expect(prompts[2]).not.toMatch(note);
  });

  it("removes the dream and its conversation", async () => {
    const { service, home } = await setup();
    const { dream } = await service.create();
    await service.remove(dream.id);
    await expect(service.get(dream.id)).rejects.toMatchObject({ code: "dream-not-found" });
    await expect(getConversation(home, dream.conversation)).rejects.toMatchObject({ code: "chat-not-found" });
  });
});

describe("state block", () => {
  it("round trips: what a person typed is what they see", async () => {
    const { dream } = await blank();
    const sent = `Hello\nthere\n\n${stateBlock(dream)}`;
    expect(withoutState(sent)).toBe("Hello\nthere");
    expect(withoutState("plain")).toBe("plain");
    // A person who types the marker themselves is not cut short.
    expect(withoutState("see [dreamer-state] here")).toBe("see [dreamer-state] here");
  });
});

describe("promotion", () => {
  const readyDream = async (service: DreamerService) => {
    const { dream } = await service.create();
    const full: DreamMeta = {
      ...dream,
      title: "Invoice triage",
      coverage: { ...dream.coverage, problem: "covered", users: "assumed", outcome: "covered" },
      brief: { ...dream.brief, title: "Invoice triage", summary: "A tool that sorts invoices", problem: "Sorted by hand", users: "Finance team", outcome: "Under a minute each", open_questions: ["Which ERP?"] },
      feasibility: { verdict: "feasible-with-conditions", reasons: ["ERP has an API"], risks: ["Scans are noisy"], assumptions: [], next_checks: ["Ask IT for API access"] },
    };
    await saveDream(service["opts"].home, full);
    return full;
  };

  it("builds the idea with assumed items labelled and what was not discussed", async () => {
    const { service } = await setup();
    const { idea, title } = draftIdea(await readyDream(service));
    expect(title).toBe("Invoice triage");
    expect(idea).toContain("A tool that sorts invoices");
    expect(idea).toMatch(/What the person said:\n- Problem: Sorted by hand\n- What success looks like: Under a minute each/);
    expect(idea).toMatch(/Assumed, not confirmed[^\n]*:\n- Who it is for: Finance team/);
    expect(idea).toMatch(/Not discussed yet:[\s\S]*- Data it touches: not discussed/);
    expect(idea).toContain("Which ERP?");
    expect(idea).toMatch(/Feasibility read \(an opinion[^)]*\): feasible-with-conditions\n- ERP has an API/);
    expect(idea.length).toBeLessThanOrEqual(20_000);
  });

  it("creates the item with the confirmed text, records it, and starts only when asked", async () => {
    const { service, pipeline } = await setup();
    const dream = await readyDream(service);
    const r = await service.promote(dream.id, { project: "acme", title: "Invoice triage", idea: "The text the person confirmed" });
    expect(pipeline.created).toEqual([{ project: "acme", title: "Invoice triage", idea: "The text the person confirmed" }]);
    expect(pipeline.started).toEqual([]);
    expect(r).toMatchObject({ item: "w-0000abcd", project: "acme", created: true, start_error: null });
  });

  it("passes the chosen skills to the item, once each", async () => {
    const { service, pipeline } = await setup();
    const dream = await readyDream(service);
    await service.promote(dream.id, { project: "acme", title: "A", idea: "x", skills: ["review", "tdd", "review"] });
    expect(pipeline.created[0]).toMatchObject({ skills: ["review", "tdd"] });
    await expect(service.promote((await readyDream(service)).id, { project: "acme", title: "A", idea: "x", skills: [""] })).rejects.toMatchObject({ code: "dream-invalid" });
    expect((await service.get(dream.id)).dream.promoted).toMatchObject({ item: "w-0000abcd", project: "acme" });
  });

  it("starts the plan when asked, and reports a failed start without losing the item", async () => {
    const { service, pipeline } = await setup();
    const a = await readyDream(service);
    expect((await service.promote(a.id, { project: "acme", title: "A", idea: "x", start: true })).start_error).toBeNull();
    expect(pipeline.started).toEqual(["w-0000abcd"]);

    const b = await readyDream(service);
    pipeline.startError = new FactoryError("mission-failed", "No firstmate");
    const r = await service.promote(b.id, { project: "acme", title: "B", idea: "x", start: true });
    expect(r.created).toBe(true);
    expect(r.start_error).toBe("No firstmate");
    expect((await service.get(b.id)).dream.promoted).not.toBeNull();
  });

  it("is idempotent", async () => {
    const { service, pipeline } = await setup();
    const dream = await readyDream(service);
    await service.promote(dream.id, { project: "acme", title: "A", idea: "x" });
    const again = await service.promote(dream.id, { project: "other", title: "B", idea: "y", start: true });
    expect(again).toMatchObject({ item: "w-0000abcd", project: "acme", created: false });
    expect(pipeline.created).toHaveLength(1);
    expect(pipeline.started).toEqual([]);
  });

  it("passes on the pipeline's refusal, such as a local-only project, and stays unpromoted", async () => {
    const { service, pipeline } = await setup();
    const dream = await readyDream(service);
    pipeline.createError = new FactoryError("pipeline-invalid", "Projects in local-only mode have no PR stages");
    await expect(service.promote(dream.id, { project: "acme", title: "A", idea: "x" })).rejects.toMatchObject({ code: "pipeline-invalid" });
    expect((await service.get(dream.id)).dream.promoted).toBeNull();
    pipeline.createError = null;
    await expect(service.promote(dream.id, { project: "", title: "A", idea: "x" })).rejects.toMatchObject({ code: "dream-invalid" });
  });
});
