import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAsk, AGENT_PROMPT_VERSION, DEFAULT_AGENT_PROMPT, DeckMetaSchema, FactoryHome, PLAN_FILE, PlanSchema, applyPlanEdits, checkPrompt, promptVersion, readAgentPrompt, readPlan, saveAgentPrompt, savePlanEdits } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const slides = [
  { id: "intro", type: "cover", title: "Welcome", chapter: "Opening", sources: ["the person"] },
  { id: "market", type: "content", title: "The market", chapter: "Where we are", sources: ["sources/documents/r-abcd/sizing.md"] },
  { id: "next", title: "Next steps" },
];

async function deckWith(content: unknown) {
  const dir = await tempDir("sf-plan-");
  await mkdir(path.join(dir, "sources"), { recursive: true });
  await writeFile(path.join(dir, PLAN_FILE), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
}

describe("the slide plan", () => {
  it("is read with defaults for what the worker left out", async () => {
    const { plan, problem } = await readPlan(await deckWith({ slides }));
    expect(problem).toBeNull();
    expect(plan?.slides[2]).toEqual({ id: "next", type: "content", title: "Next steps", chapter: "", sources: [], included: true });
  });

  it("is absent, or unusable with a reason, and never throws", async () => {
    expect(await readPlan(await tempDir("sf-plan-"))).toEqual({ plan: null, problem: null });
    expect((await readPlan(await deckWith("{nope"))).problem).toMatch(/not valid JSON/);
    expect((await readPlan(await deckWith({ slides: [] }))).problem).toMatch(/expected shape/);
    expect((await readPlan(await deckWith({ slides: [{ id: "a", title: "A" }, { id: "a", title: "B" }] }))).problem).toMatch(/Two slides have the id a/);
    expect((await readPlan(await deckWith({ slides: [{ id: "../x", title: "A" }] }))).problem).toMatch(/expected shape/);
    expect((await readPlan(await deckWith({ slides: [{ id: "a", title: "x".repeat(500) }] }))).plan).toBeNull();
    expect((await readPlan(await deckWith("x".repeat(500_000)))).problem).toMatch(/too large/);
  });

  it("lets the person reorder and leave slides out, and nothing else", async () => {
    const dir = await deckWith({ slides });
    const next = await savePlanEdits(dir, { order: ["next", "intro", "market"], excluded: ["market"] });
    expect(next.slides.map((s) => [s.id, s.included])).toEqual([["next", true], ["intro", true], ["market", false]]);
    expect(next.slides[1]?.sources).toEqual(["the person"]);
    expect(PlanSchema.parse(JSON.parse(await readFile(path.join(dir, PLAN_FILE), "utf8")))).toEqual(next);
    await expect(savePlanEdits(dir, { order: ["next"], excluded: [] })).rejects.toMatchObject({ code: "presentation-invalid" });
    await expect(savePlanEdits(dir, { order: ["next", "intro", "market", "ghost"], excluded: [] })).rejects.toMatchObject({ code: "presentation-invalid" });
    await expect(savePlanEdits(dir, { order: ["next", "next", "intro"], excluded: [] })).rejects.toMatchObject({ code: "presentation-invalid" });
    await expect(savePlanEdits(dir, { order: ["next", "intro", "market"], excluded: ["ghost"] })).rejects.toMatchObject({ code: "presentation-invalid" });
    await expect(savePlanEdits(dir, { order: ["next", "intro", "market"], excluded: ["next", "intro", "market"] })).rejects.toMatchObject({ code: "presentation-invalid" });
    await expect(savePlanEdits(dir, { order: ["next", "intro", "market"], title: "x" })).rejects.toMatchObject({ code: "presentation-invalid" });
    await expect(savePlanEdits(await tempDir("sf-plan-"), { order: ["a"] })).rejects.toMatchObject({ code: "presentation-invalid" });
  });

  it("changes nothing in a plan whose edits are the plan as it was", () => {
    const plan = PlanSchema.parse({ slides });
    expect(applyPlanEdits(plan, { order: plan.slides.map((s) => s.id), excluded: [] })).toEqual(plan);
  });

  it("leaves decks that never had one unchanged", () => {
    const base = { id: "00000000-0000-0000-0000-000000000000", slug: "a", company: "A", website: "", meeting: "", date: "", language: "en", conversation: null, brand_approved: true, template_approved: true, created_at: "x", updated_at: "x" };
    expect(DeckMetaSchema.parse(base).plan_approved).toBeUndefined();
  });
});

describe("the new questions", () => {
  it("are read: a plan gate and a documents question", () => {
    expect(parseAsk('```ask\n{"type":"approve","question":"Plan?","gate":"plan","preview":"sources/plan.json"}\n```').ask).toMatchObject({ type: "approve", gate: "plan" });
    expect(parseAsk('```ask\n{"type":"documents","question":"Which?","topic":"sunflower"}\n```').ask).toEqual({ type: "documents", question: "Which?", topic: "sunflower" });
    expect(parseAsk('```ask\n{"type":"documents"}\n```').ask).toBeNull();
  });
});

describe("the worker prompt versions", () => {
  it("knows its own version, and treats a prompt from before versions as the first", async () => {
    expect(promptVersion(DEFAULT_AGENT_PROMPT)).toBe(AGENT_PROMPT_VERSION);
    expect(promptVersion("Make decks.")).toBe(1);
    expect(checkPrompt(DEFAULT_AGENT_PROMPT).ok).toBe(true);
    expect(checkPrompt(DEFAULT_AGENT_PROMPT.replace(/plan\.json/g, "p")).ok).toBe(false);
  });

  it("offers the new default to an edited old prompt, and never to the default or an up to date one", async () => {
    const home = await FactoryHome.init(path.join(await tempDir(), "home"));
    expect(await readAgentPrompt(home)).toMatchObject({ is_default: true, update_available: false, version: AGENT_PROMPT_VERSION });
    const old = DEFAULT_AGENT_PROMPT.replace(/<!-- prompt-version: \d+ -->/, "").replace("Plan:", "Pln:");
    const saved = await saveAgentPrompt(home, old);
    expect(saved).toMatchObject({ update_available: true, version: 1, default_version: AGENT_PROMPT_VERSION });
    expect(saved.content).toBe(old);
    expect((await saveAgentPrompt(home, `${DEFAULT_AGENT_PROMPT}\nBe brief.`)).update_available).toBe(false);
  });
});
