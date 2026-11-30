import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryChatService, ClaudeLoginReader, DECK_SKILL, DOCUMENTS_NOTE, FactoryHome, SKILL_REQUIRED_FILES, addFileToEntry, createFolderReference, deckDir, getDeck } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";
import { answer, fakeClaude, type FakeClaude } from "../../core/test/fake-claude";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });

let base: string;
let home: FactoryHome;
let fake: FakeClaude;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-docs-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  fake = await fakeClaude(base);
  const login = new ClaudeLoginReader({ env: {}, cacheMs: 0, exec: async () => ({ code: 0, stdout: SIGNED_IN, stderr: "" }) });
  const globalDir = path.join(base, "claude", "skills");
  const skillDir = path.join(globalDir, DECK_SKILL);
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, "SKILL.md"), `---\nname: ${DECK_SKILL}\ndescription: Builds a client deck\n---\nBody\n`);
  for (const rel of SKILL_REQUIRED_FILES) {
    await mkdir(path.dirname(path.join(skillDir, rel)), { recursive: true });
    await writeFile(path.join(skillDir, rel), "x");
  }
  const chat = new FactoryChatService({ home, login, bin: fake.bin, env: fake.env, skills: { home, globalDir } });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], claude: { configDir: path.join(base, "claude"), login }, globalSkillsDir: globalDir, chat, supervisorStatus: () => null });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const call = (method: string, url: string, body?: unknown) =>
  app.request(url, { method, headers: { host: HOST, authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (res: Response): Promise<any> => res.json();

async function seeded() {
  const entry = await createFolderReference(home, { title: "Sunflower research", tags: "sunflower", note: "Market work" });
  await addFileToEntry(home, entry.id, "market/sizing.md", Buffer.from("# Market sizing\nTotal market 4B"));
  const res = await call("POST", "/api/presentations", { company: "Sunflower" });
  return { entry, deck: (await json(res)).deck as { id: string; slug: string } };
}

describe("documents for a deck", () => {
  it("needs the token and a real deck", async () => {
    const { deck } = await seeded();
    expect((await app.request(`/api/presentations/${deck.id}/documents/suggest`, { headers: { host: HOST } })).status).toBe(401);
    expect((await call("GET", "/api/presentations/00000000-0000-0000-0000-000000000000/documents/suggest")).status).toBe(404);
  });

  it("suggests entries for the topic, and for what the person types", async () => {
    const { entry, deck } = await seeded();
    const first = await json(await call("GET", `/api/presentations/${deck.id}/documents/suggest`));
    expect(first.chosen).toEqual([]);
    expect(first.candidates[0]).toMatchObject({ ref: entry.id, tree: true, files: [{ path: "market/sizing.md", kind: "text" }] });
    const typed = await json(await call("GET", `/api/presentations/${deck.id}/documents/suggest?q=${encodeURIComponent("nothing like it")}`));
    expect(typed.candidates[0].reason).toBe("No word of the topic matches");
  });

  it("copies the chosen files into the deck, keeps what was copied, and tells the worker once", async () => {
    const { entry, deck } = await seeded();
    const res = await call("PUT", `/api/presentations/${deck.id}/documents`, { documents: [{ ref: entry.id, path: "market/sizing.md" }, { ref: entry.id, path: "market/invented.md" }] });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.staged).toHaveLength(1);
    expect(body.skipped).toEqual([expect.objectContaining({ path: "market/invented.md" })]);
    expect(body.deck.documents).toEqual([{ ref: entry.id, path: "market/sizing.md" }]);
    const dir = deckDir(home, deck.slug);
    expect(await readFile(path.join(dir, "sources/documents", entry.id, "market/sizing.md"), "utf8")).toContain("4B");
    expect((await json(await call("GET", `/api/presentations/${deck.id}/documents/suggest`))).chosen).toEqual([{ ref: entry.id, path: "market/sizing.md" }]);

    await fake.say(answer("Read them.", "s1"));
    await (await call("POST", `/api/presentations/${deck.id}/turn`, {})).text();
    expect((await fake.calls())[0]?.args.join(" ")).toContain(DOCUMENTS_NOTE.slice(0, 40));
    expect((await getDeck(home, deck.id)).documents_edited).toBe(false);
    await fake.say(answer("Again.", "s1"), 2);
    await (await call("POST", `/api/presentations/${deck.id}/turn`, { prompt: "go on" })).text();
    expect((await fake.calls())[1]?.args.join(" ")).not.toContain(DOCUMENTS_NOTE.slice(0, 40));
  });

  it("refuses a malformed choice, too many and a turn in the way", async () => {
    const { entry, deck } = await seeded();
    expect((await call("PUT", `/api/presentations/${deck.id}/documents`, { documents: [{ ref: entry.id, extra: 1 }] })).status).toBe(400);
    expect((await call("PUT", `/api/presentations/${deck.id}/documents`, { documents: Array.from({ length: 41 }, () => ({ ref: entry.id, path: "market/sizing.md" })) })).status).toBe(400);
    expect((await call("PUT", `/api/presentations/${deck.id}/documents`, { documents: [], extra: 1 })).status).toBe(400);
    await writeFile(path.join(fake.dir, "slow"), "");
    const turn = await call("POST", `/api/presentations/${deck.id}/turn`, {});
    const busy = await call("PUT", `/api/presentations/${deck.id}/documents`, { documents: [] });
    expect(busy.status).toBe(409);
    expect((await json(busy)).code).toBe("chat-busy");
    await call("POST", `/api/presentations/${deck.id}/stop`);
    await turn.text().catch(() => "");
  });
});

describe("the slide plan of a deck", () => {
  const PLAN = { slides: [{ id: "intro", type: "cover", title: "Welcome", chapter: "Opening", sources: ["the person"] }, { id: "market", title: "Market", chapter: "Where we are" }] };

  async function deckAtTemplate() {
    const res = await call("POST", "/api/presentations", { company: "Sunflower" });
    const deck = (await json(res)).deck as { id: string; slug: string };
    await fake.say(answer("Brand.", "s1"));
    await (await call("POST", `/api/presentations/${deck.id}/turn`, {})).text();
    await fake.say(answer("Template.", "s1"), 2);
    await (await call("POST", `/api/presentations/${deck.id}/turn`, { approve: "brand" })).text();
    await fake.say(answer("Built.", "s1"), 3);
    await (await call("POST", `/api/presentations/${deck.id}/turn`, { approve: "template" })).text();
    return deck;
  }
  const writePlan = async (slug: string, plan: unknown) => {
    await mkdir(path.join(deckDir(home, slug), "sources"), { recursive: true });
    await writeFile(path.join(deckDir(home, slug), "sources/plan.json"), JSON.stringify(plan));
  };
  const stage = async (id: string) => (await json(await call("GET", `/api/presentations/${id}`))).state.stage;

  it("is a step only once the worker has written one, and then waits for approval", async () => {
    const deck = await deckAtTemplate();
    expect(await stage(deck.id)).toBe("content");
    expect(await json(await call("GET", `/api/presentations/${deck.id}/plan`))).toEqual({ plan: null, problem: null, approved: false });
    await writePlan(deck.slug, PLAN);
    expect(await stage(deck.id)).toBe("plan");
    const got = await json(await call("GET", `/api/presentations/${deck.id}/plan`));
    expect(got.plan.slides).toHaveLength(2);
    await writePlan(deck.slug, { slides: "nope" });
    expect((await json(await call("GET", `/api/presentations/${deck.id}/plan`))).problem).toMatch(/expected shape/);
    expect(await stage(deck.id)).toBe("content");
  });

  it("keeps the person's order and exclusions, tells the worker once, and records the approval", async () => {
    const deck = await deckAtTemplate();
    await writePlan(deck.slug, PLAN);
    const saved = await json(await call("PUT", `/api/presentations/${deck.id}/plan`, { order: ["market", "intro"], excluded: ["intro"] }));
    expect(saved.plan.slides.map((s: { id: string; included: boolean }) => [s.id, s.included])).toEqual([["market", true], ["intro", false]]);
    expect((await call("PUT", `/api/presentations/${deck.id}/plan`, { order: ["market"] })).status).toBe(400);
    expect((await call("PUT", `/api/presentations/${deck.id}/plan`, "nope")).status).toBe(400);

    await fake.say(answer("Building.", "s1"), 4);
    await (await call("POST", `/api/presentations/${deck.id}/turn`, { approve: "plan" })).text();
    expect((await fake.calls())[3]?.args.join(" ")).toContain("changed the slide plan");
    expect(await stage(deck.id)).toBe("content");
    expect((await getDeck(home, deck.id))).toMatchObject({ plan_approved: true, plan_edited: false });
    // An approved plan is changed by asking the worker, not by editing the file under it.
    expect((await call("PUT", `/api/presentations/${deck.id}/plan`, { order: ["market", "intro"], excluded: [] })).status).toBe(409);
  });

  it("refuses to approve a plan that is not there, or one before the template", async () => {
    const deck = await deckAtTemplate();
    const none = await call("POST", `/api/presentations/${deck.id}/turn`, { approve: "plan" });
    expect(none.status).toBe(400);
    const fresh = (await json(await call("POST", "/api/presentations", { company: "Other" }))).deck as { id: string };
    await fake.say(answer("Brand.", "s9"), 5);
    await (await call("POST", `/api/presentations/${fresh.id}/turn`, {})).text();
    expect((await call("POST", `/api/presentations/${fresh.id}/turn`, { approve: "plan" })).status).toBe(400);
  });

  it("never puts a step in front of a deck that was past its template before plans existed", async () => {
    const deck = await deckAtTemplate();
    const { saveDeck } = await import("@factory/core");
    const old = await getDeck(home, deck.id);
    const { plan_approved: _unused, ...legacy } = old;
    await saveDeck(home, legacy);
    await writePlan(deck.slug, PLAN);
    expect(await stage(deck.id)).toBe("content");
  });
});
