import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClaudeLoginReader, DECK_SKILL, FactoryChatService, FactoryHome, PresentationService, type Run, SKILL_REQUIRED_FILES, deckDir, getDeck, saveDeck } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";
import { answer, fakeClaude, type FakeClaude } from "../../core/test/fake-claude";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });
const BRAND = {
  roles: { primary: "#0b6e99", secondary: "#f28c28", accent: null, ink: "#12303f", paper: "#ffffff", muted: "#5d7280" },
  fonts: { heading: { family: "Heebo", files: [] }, body: { family: "Heebo", files: [] } },
  logos: { client: "assets/client-logo.svg", client_on_dark: null, mantis: "assets/mantis-logo.png" },
  hero: null,
  tagline: null,
};

let base: string;
let home: FactoryHome;
let fake: FakeClaude;
let app: ReturnType<typeof createApp>;
let ran: string[][];
let pageExit = 0;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-brand-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  fake = await fakeClaude(base);
  ran = [];
  pageExit = 0;
  const login = new ClaudeLoginReader({ env: {}, cacheMs: 0, exec: async () => ({ code: 0, stdout: SIGNED_IN, stderr: "" }) });
  const globalDir = path.join(base, "claude", "skills");
  const skillDir = path.join(globalDir, DECK_SKILL);
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, "SKILL.md"), `---\nname: ${DECK_SKILL}\ndescription: Builds a client deck\n---\nBody\n`);
  for (const rel of SKILL_REQUIRED_FILES) {
    await mkdir(path.dirname(path.join(skillDir, rel)), { recursive: true });
    await writeFile(path.join(skillDir, rel), "x");
  }
  const skills = { home, globalDir };
  const chat = new FactoryChatService({ home, login, bin: fake.bin, env: fake.env, skills });
  const run: Run = async (_bin, args) => {
    ran.push(args);
    if (args[1]?.endsWith("place_asset.py")) {
      const brand = JSON.parse(await readFile(path.join(args[2] as string, "brand.json"), "utf8"));
      brand.hero = "assets/hero.jpg";
      await writeFile(path.join(args[2] as string, "brand.json"), JSON.stringify(brand));
    }
    if (args[1]?.endsWith("brandbook.py") && pageExit !== 0) return { code: pageExit, stdout: "", stderr: "boom" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const presentations = new PresentationService({ home, chat, skills, run });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], claude: { configDir: path.join(base, "claude"), login }, globalSkillsDir: globalDir, chat, presentations, supervisorStatus: () => null });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const call = (method: string, url: string, body?: unknown) =>
  app.request(url, { method, headers: { host: HOST, authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (res: Response): Promise<any> => res.json();

/** A deck whose worker has already had its first turn and has made the brand. */
async function deckWithBrand(withBrand = true) {
  const deck = (await json(await call("POST", "/api/presentations", { company: "Acme", website: "https://acme.example" }))).deck as { id: string; slug: string };
  await fake.say(answer("Measured.", "s1"));
  await (await call("POST", `/api/presentations/${deck.id}/turn`, {})).text();
  const dir = deckDir(home, deck.slug);
  if (withBrand) {
    await writeFile(path.join(dir, "brand.json"), JSON.stringify(BRAND));
    await mkdir(path.join(dir, ".probe", "logo-candidates"), { recursive: true });
    await writeFile(path.join(dir, ".probe", "logo-candidates", "01-a.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
    await writeFile(path.join(dir, ".probe", "hero-candidate-1.jpg"), "jpg");
    await writeFile(path.join(dir, ".probe", "probe.json"), JSON.stringify({ colours: [{ hex: "#0b6e99" }] }));
  }
  return { ...deck, dir };
}

describe("the brand of a presentation", () => {
  it("needs the token", async () => {
    const deck = await deckWithBrand();
    const bare = (url: string) => app.request(url, { headers: { host: HOST } });
    expect((await bare(`/api/presentations/${deck.id}/brand`)).status).toBe(401);
    expect((await bare(`/api/presentations/${deck.id}/brand/candidates/hero-candidate-1.jpg`)).status).toBe(401);
  });

  it("reads the brand with what was found on the site, and null before the worker made it", async () => {
    const early = await deckWithBrand(false);
    expect(await json(await call("GET", `/api/presentations/${early.id}/brand`))).toEqual({ brand: null });
    const deck = await deckWithBrand();
    const got = (await json(await call("GET", `/api/presentations/${deck.id}/brand`))).brand;
    expect(got.roles.primary).toBe("#0b6e99");
    expect(got.candidates.logos).toEqual([{ id: "logo-candidates/01-a.svg", kind: "logo" }]);
    expect(got.candidates.colours).toEqual([{ hex: "#0b6e99", neutral: false }]);
    expect((await call("GET", "/api/presentations/00000000-0000-0000-0000-000000000000/brand")).status).toBe(404);
  });

  it("serves a candidate as a picture that cannot run anything, and nothing else from the hidden folder", async () => {
    const deck = await deckWithBrand();
    const ok = await call("GET", `/api/presentations/${deck.id}/brand/candidates/logo-candidates/01-a.svg`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/svg+xml");
    expect(ok.headers.get("content-security-policy")).toContain("sandbox");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    for (const id of ["probe.json", "..%2Fbrand.json", "../brand.json", "logo-candidates/missing.svg", "%E0%A4%A", "logo-candidates%2F..%2F..%2Fbrand.json"]) {
      expect((await call("GET", `/api/presentations/${deck.id}/brand/candidates/${id}`)).status, id).toBe(404);
    }
    expect((await call("GET", `/api/presentations/${deck.id}/files/.probe/hero-candidate-1.jpg`)).status).toBe(404);
  });

  it("applies a choice, makes the page again, and tells the worker once on its next turn", async () => {
    const deck = await deckWithBrand();
    const res = await call("PUT", `/api/presentations/${deck.id}/brand`, { roles: { primary: "#112233" }, hero: "hero-candidate-1.jpg", tagline: "Build it right" });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.brand).toMatchObject({ roles: { primary: "#112233" }, hero: "assets/hero.jpg", tagline: "Build it right" });
    expect(body.warnings).toEqual([]);
    expect(body.deck.brand_edited).toBe(true);
    expect(ran.map((a) => path.basename(a[1] as string))).toEqual(["place_asset.py", "brandbook.py"]);
    expect(JSON.parse(await readFile(path.join(deck.dir, "brand.json"), "utf8")).roles.primary).toBe("#112233");

    await fake.say(answer("Seen.", "s1"), 2);
    await (await call("POST", `/api/presentations/${deck.id}/turn`, { prompt: "go on" })).text();
    const prompts = (await fake.calls()).map((c) => JSON.stringify(c));
    expect(prompts.filter((p) => p.includes("changed the brand in the factory"))).toHaveLength(1);
    expect((await getDeck(home, deck.id)).brand_edited).toBe(false);
    await fake.say(answer("Again.", "s1"), 3);
    await (await call("POST", `/api/presentations/${deck.id}/turn`, { prompt: "more" })).text();
    expect((await fake.calls()).map((c) => JSON.stringify(c)).filter((p) => p.includes("changed the brand in the factory"))).toHaveLength(1);
  });

  it("still records the edit, and resets an approved template, when the page fails after files were changed", async () => {
    const deck = await deckWithBrand();
    await saveDeck(home, { ...(await getDeck(home, deck.id)), template_approved: true });
    pageExit = 2;
    const res = await call("PUT", `/api/presentations/${deck.id}/brand`, { roles: { primary: "#112233" }, resetTemplate: true });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.parse(await readFile(path.join(deck.dir, "brand.json"), "utf8")).roles.primary).toBe("#112233");
    const after = await getDeck(home, deck.id);
    expect(after.brand_edited).toBe(true);
    expect(after.template_approved).toBe(false);
  });

  it("refuses what is wrong with a status and changes nothing", async () => {
    const deck = await deckWithBrand();
    const put = (b: unknown) => call("PUT", `/api/presentations/${deck.id}/brand`, b);
    expect((await put({ roles: { primary: "blue" } })).status).toBe(400);
    expect((await put({ roles: { primary: "#fff" }, bogus: 1 })).status).toBe(400);
    expect((await put({ hero: "../../etc/passwd" })).status).toBe(400);
    expect((await put({})).status).toBe(400);
    expect((await call("PUT", "/api/presentations/00000000-0000-0000-0000-000000000000/brand", { tagline: "x" })).status).toBe(404);
    expect(ran).toEqual([]);
    const early = await deckWithBrand(false);
    expect((await call("PUT", `/api/presentations/${early.id}/brand`, { tagline: "x" })).status).toBe(400);
  });

  it("is busy while the worker is working", async () => {
    const deck = await deckWithBrand();
    await fake.say(answer("Working.", "s1"), 2);
    const turn = await call("POST", `/api/presentations/${deck.id}/turn`, { prompt: "go" });
    const res = await call("PUT", `/api/presentations/${deck.id}/brand`, { tagline: "x" });
    expect(res.status).toBe(409);
    expect((await json(res)).code).toBe("chat-busy");
    await turn.text();
  });

  it("asks before it undoes an approved template, and only then does", async () => {
    const deck = await deckWithBrand();
    await saveDeck(home, { ...(await getDeck(home, deck.id)), brand_approved: true, template_approved: true });
    const refused = await call("PUT", `/api/presentations/${deck.id}/brand`, { tagline: "x" });
    expect(refused.status).toBe(409);
    expect((await json(refused)).code).toBe("presentation-blocked");
    expect(ran).toEqual([]);
    const ok = await json(await call("PUT", `/api/presentations/${deck.id}/brand`, { tagline: "x", resetTemplate: true }));
    expect(ok.deck).toMatchObject({ brand_approved: true, template_approved: false });
    expect(ok.state.stage).toBe("template");
  });
});
