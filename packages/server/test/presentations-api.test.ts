import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryChatService, ClaudeLoginReader, DECK_SKILL, DEFAULT_AGENT_PROMPT, FactoryHome, SKILL_REQUIRED_FILES, deckDir } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";
import { answer, fakeClaude, type FakeClaude } from "../../core/test/fake-claude";
import { eventually } from "../../core/test/helpers";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });
const SKILL_MD = `---\nname: ${DECK_SKILL}\ndescription: Builds a client deck\n---\nBody\n`;
const ASK = '```ask\n{"type":"approve","question":"Right?","gate":"brand"}\n```';

let base: string;
let home: FactoryHome;
let fake: FakeClaude;
let skillDir: string;
let app: ReturnType<typeof createApp>;
let signedIn = SIGNED_IN;

async function install(complete: boolean) {
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, "SKILL.md"), SKILL_MD);
  if (!complete) return;
  for (const rel of SKILL_REQUIRED_FILES) {
    await mkdir(path.dirname(path.join(skillDir, rel)), { recursive: true });
    await writeFile(path.join(skillDir, rel), "x");
  }
}

beforeEach(async () => {
  signedIn = SIGNED_IN;
  base = await mkdtemp(path.join(tmpdir(), "sf-pres-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  fake = await fakeClaude(base);
  const login = new ClaudeLoginReader({ env: {}, cacheMs: 0, exec: async () => ({ code: 0, stdout: signedIn, stderr: "" }) });
  const globalDir = path.join(base, "claude", "skills");
  skillDir = path.join(globalDir, DECK_SKILL);
  const skills = { home, globalDir };
  const chat = new FactoryChatService({ home, login, bin: fake.bin, env: fake.env, skills });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], claude: { configDir: path.join(base, "claude"), login }, globalSkillsDir: globalDir, chat, supervisorStatus: () => null });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const headers = (extra: Record<string, string> = {}) => ({ host: HOST, authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...extra });
const call = (method: string, url: string, body?: unknown, extra: Record<string, string> = {}) =>
  app.request(url, { method, headers: headers(extra), body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (res: Response): Promise<any> => res.json();

async function events(res: Response): Promise<{ event: string; data: any }[]> {
  return (await res.text())
    .split("\n\n")
    .filter((b) => b.trim() !== "")
    .map((block) => ({ event: /^event: (.*)$/m.exec(block)?.[1] ?? "message", data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null") }));
}

async function newDeck(body: object = { company: "Acme", website: "https://acme.example" }) {
  const res = await call("POST", "/api/presentations", body);
  expect(res.status).toBe(201);
  return (await json(res)).deck as { id: string; slug: string };
}

describe("presentations", () => {
  it("needs the token", async () => {
    expect((await app.request("/api/presentations", { headers: { host: HOST } })).status).toBe(401);
    expect((await app.request("/api/presentations/worker/prompt", { headers: { host: HOST } })).status).toBe(401);
  });

  it("says the skill is missing and refuses to create a deck without it", async () => {
    const list = await json(await call("GET", "/api/presentations"));
    expect(list).toMatchObject({ decks: [], skill: { installed: false, complete: false } });
    const res = await call("POST", "/api/presentations", { company: "Acme" });
    expect(res.status).toBe(503);
    expect((await json(res)).code).toBe("presentation-skill-missing");
  });

  it("creates, lists, streams a turn that ends in a question, and deletes", async () => {
    await install(true);
    const bad = await call("POST", "/api/presentations", { company: "", extra: 1 });
    expect(bad.status).toBe(400);
    const deck = await newDeck();

    await fake.say(answer(`Measured.\n\n${ASK}`, "s1"));
    const res = await call("POST", `/api/presentations/${deck.id}/turn`, {});
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const got = await events(res);
    expect(got.map((e) => e.event)).toEqual(["session", "text", "text", "done", "ask", "deck"]);
    expect(got.find((e) => e.event === "ask")?.data.ask).toMatchObject({ type: "approve", gate: "brand" });
    expect(got.at(-1)?.data.state.stage).toBe("brand");

    const one = await json(await call("GET", `/api/presentations/${deck.id}`));
    expect(one.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant"]);
    expect(one.messages[1]).toMatchObject({ text: "Measured.", ask: { type: "approve" } });

    // The worker's conversation never shows up in the chat page's list.
    expect((await json(await call("GET", "/api/chat/conversations"))).conversations).toEqual([]);
    expect((await json(await call("GET", "/api/presentations"))).decks).toHaveLength(1);

    await fake.say(answer("Template", "s1"), 2);
    await events(await call("POST", `/api/presentations/${deck.id}/turn`, { approve: "brand" }));
    expect((await json(await call("GET", `/api/presentations/${deck.id}`))).state.stage).toBe("template");

    expect((await call("DELETE", `/api/presentations/${deck.id}`)).status).toBe(200);
    expect((await call("GET", `/api/presentations/${deck.id}`)).status).toBe(404);
  });

  it("keeps the worker going when the stream is closed, replays it on /events, and ends it only on /stop", async () => {
    await install(true);
    const deck = await newDeck();
    // Idle: nothing to watch.
    expect((await call("GET", `/api/presentations/${deck.id}/events`)).status).toBe(204);
    expect((await call("GET", `/api/presentations/00000000-0000-0000-0000-000000000000/events`)).status).toBe(404);

    await writeFile(path.join(fake.dir, "slow"), "");
    const res = await call("POST", `/api/presentations/${deck.id}/turn`, {});
    expect(res.status).toBe(200);
    // The tab closes: the stream is cancelled and the turn must not care.
    await res.body?.cancel();
    await new Promise((r) => setTimeout(r, 400));

    const list = await json(await call("GET", "/api/presentations"));
    expect(Object.keys(list.working)).toEqual([deck.id]);
    expect((await json(await call("GET", `/api/presentations/${deck.id}`))).state.working).toMatchObject({ activity: null });
    const pid = await eventually(async () => Number((await readFile(path.join(fake.dir, "pid"), "utf8")).trim()) || null, "the worker to write its pid");
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect((await call("POST", `/api/presentations/${deck.id}/turn`, { prompt: "again" })).status).toBe(409);

    // A new page attaches and sees the turn from its first event, until Stop ends it.
    const watching = await call("GET", `/api/presentations/${deck.id}/events`);
    expect(watching.status).toBe(200);
    const seen = events(watching);
    expect((await json(await call("POST", `/api/presentations/${deck.id}/stop`))).stopped).toBe(true);
    const got = await seen;
    expect(got[0]?.event).toBe("session");
    expect(got.at(-1)).toMatchObject({ event: "deck", data: { state: { working: null } } });
    await eventually(() => {
      try {
        process.kill(pid, 0);
        return null;
      } catch {
        return true;
      }
    }, "the worker process to end");
    expect(() => process.kill(pid, 0)).toThrow();
    expect((await json(await call("POST", `/api/presentations/${deck.id}/stop`))).stopped).toBe(false);
    expect((await json(await call("GET", "/api/presentations"))).working).toEqual({});
  });

  it("refuses bad turns with a status before any stream starts", async () => {
    await install(true);
    const deck = await newDeck();
    expect((await call("POST", `/api/presentations/${deck.id}/turn`, { approve: "brand" })).status).toBe(400);
    expect((await call("POST", `/api/presentations/${deck.id}/turn`, { approve: "brand", changes: "brand" })).status).toBe(400);
    expect((await call("POST", `/api/presentations/${deck.id}/turn`, { bogus: true })).status).toBe(400);
    expect((await call("POST", `/api/presentations/00000000-0000-0000-0000-000000000000/turn`, {})).status).toBe(404);
    signedIn = JSON.stringify({ loggedIn: false });
    const res = await call("POST", `/api/presentations/${deck.id}/turn`, {});
    expect(res.status).toBe(503);
    expect((await json(res)).code).toBe("chat-unavailable");
  });

  it("edits and resets the worker prompt, warning when the ask rules are gone", async () => {
    const first = await json(await call("GET", "/api/presentations/worker/prompt"));
    expect(first).toMatchObject({ content: DEFAULT_AGENT_PROMPT, is_default: true, check: { ok: true } });
    const saved = await json(await call("PUT", "/api/presentations/worker/prompt", { content: "Make decks." }));
    expect(saved).toMatchObject({ content: "Make decks.", is_default: false, check: { ok: false } });
    expect((await call("PUT", "/api/presentations/worker/prompt", { content: "" })).status).toBe(400);
    const secret = await call("PUT", "/api/presentations/worker/prompt", { content: "ANTHROPIC_API_KEY=sk-ant-abcdefghijklmnop1234" });
    expect(secret.status).toBe(409);
    const check = await json(await call("POST", "/api/presentations/worker/prompt/check", { content: "Make decks." }));
    expect(check.ok).toBe(false);
    expect((await json(await call("POST", "/api/presentations/worker/prompt/check", { content: DEFAULT_AGENT_PROMPT }))).ok).toBe(true);
    expect((await json(await call("POST", "/api/presentations/worker/prompt/reset"))).is_default).toBe(true);
  });

  it("edits the skill with a backup each time, and restores", async () => {
    const missing = await json(await call("GET", "/api/presentations/worker/skill"));
    expect(missing).toMatchObject({ content: null, health: { installed: false } });
    expect((await call("PUT", "/api/presentations/worker/skill", { content: SKILL_MD })).status).toBe(503);

    await install(false);
    const stub = await json(await call("GET", "/api/presentations/worker/skill"));
    expect(stub).toMatchObject({ content: SKILL_MD, health: { installed: true, complete: false }, backups: [] });
    expect(stub.health.missing).toContain("scripts/build_deck.py");

    const edited = SKILL_MD.replace("Body", "New body");
    const put = await json(await call("PUT", "/api/presentations/worker/skill", { content: edited }));
    expect(put.backups).toHaveLength(1);
    expect((await call("PUT", "/api/presentations/worker/skill", { content: "nothing" })).status).toBe(400);
    const old = await json(await call("GET", `/api/presentations/worker/skill/backups/${put.backup}`));
    expect(old.content).toBe(SKILL_MD);
    const back = await json(await call("POST", "/api/presentations/worker/skill/restore", { id: put.backup }));
    expect(back.content).toBe(SKILL_MD);
    expect(back.backups).toHaveLength(2);
    expect((await call("GET", "/api/presentations/worker/skill/backups/..%2F..%2Fx")).status).toBe(404);
  });

  it("serves deck files with a locked-down policy, and nothing outside the folder", async () => {
    await install(true);
    const deck = await newDeck();
    const dir = deckDir(home, deck.slug);
    await mkdir(path.join(dir, "final"), { recursive: true });
    await writeFile(path.join(dir, "final", "deck.html"), "<h1>Deck</h1><script>alert(1)</script>");
    await writeFile(path.join(dir, "notes.py"), "print(1)");
    await writeFile(path.join(base, "secret.html"), "secret");
    await symlink(path.join(base, "secret.html"), path.join(dir, "leak.html"));

    const ok = await call("GET", `/api/presentations/${deck.id}/files/final/deck.html`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("text/html");
    expect(ok.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(ok.headers.get("content-security-policy")).toMatch(/^sandbox;/);
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await ok.text()).toContain("<h1>Deck</h1>");

    for (const rel of ["notes.py", "leak.html", "..%2Fsecret.html", "%2Fetc%2Fpasswd", "missing.html", ".hidden.html", "%00"]) {
      expect((await call("GET", `/api/presentations/${deck.id}/files/${rel}`)).status, rel).toBe(404);
    }
    expect((await app.request(`/api/presentations/${deck.id}/files/final/deck.html`, { headers: { host: HOST } })).status).toBe(401);

    const state = (await json(await call("GET", `/api/presentations/${deck.id}`))).state;
    expect(state.files.map((f: { path: string }) => f.path)).toContain("final/deck.html");
  });

  describe("the review frame", () => {
    const deckHtml = '<body><div class="deck"><section class="slide" data-id="intro"><h1>Hi</h1></section></div><script>fetch("/x")</script></body>';
    async function setup() {
      await install(true);
      const deck = await newDeck();
      const other = await newDeck({ company: "Other" });
      const dir = deckDir(home, deck.slug);
      await mkdir(path.join(dir, "final"), { recursive: true });
      await writeFile(path.join(dir, "final", "deck.html"), deckHtml);
      await writeFile(path.join(dir, "final", "other.html"), "<p>o</p>");
      await writeFile(path.join(base, "secret.html"), "secret");
      await symlink(path.join(base, "secret.html"), path.join(dir, "leak.html"));
      return { deck, other };
    }
    const ticketFor = async (id: string, file: string) => call("POST", `/api/presentations/${id}/files-ticket`, { path: file });
    const open = (url: string, method = "GET") => app.request(url, { method, headers: { host: HOST } });

    it("runs the deck from a ticketed address with a script policy that reaches nothing", async () => {
      const { deck } = await setup();
      const res = await ticketFor(deck.id, "final/deck.html");
      expect(res.status).toBe(200);
      const { url } = await json(res);
      expect(url).toMatch(/^\/deck-view\/[\w-]+\.[\w-]+\/deck\.html$/);
      // No token: the ticket is the permission, and it is only good for a GET.
      const page = await open(url);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-security-policy")).toBe("sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'");
      expect(page.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(page.headers.get("cache-control")).toContain("no-store");
      expect(page.headers.get("x-content-type-options")).toBe("nosniff");
      const html = await page.text();
      expect(html).toContain('data-id="intro"');
      expect(html).toContain('factory: "deck"');
      expect(html.indexOf("factory:")).toBeGreaterThan(html.indexOf("fetch("));
      expect((await open(url, "POST")).status).not.toBe(200);
    });

    it("refuses what the ticket was not issued for", async () => {
      const { deck, other } = await setup();
      const needsToken = await app.request(`/api/presentations/${deck.id}/files-ticket`, { method: "POST", headers: { host: HOST, "content-type": "application/json" }, body: JSON.stringify({ path: "final/deck.html" }) });
      expect(needsToken.status).toBe(401);
      for (const [id, file] of [
        [deck.id, "final/missing.html"],
        [deck.id, "leak.html"],
        [deck.id, "../secret.html"],
        [deck.id, "final/deck.png"],
        [other.id, "final/deck.html"],
      ] as const) {
        expect((await ticketFor(id, file)).status, `${id} ${file}`).toBe(404);
      }
      const { url } = await json(await ticketFor(deck.id, "final/deck.html"));
      const [, , ticket] = url.split("/");
      // A ticket cannot be pointed at another file or deck by editing the address: only the signed scope counts.
      const forged = `${ticket.split(".")[0]}.${"A".repeat(43)}`;
      expect((await open(`/deck-view/${forged}/deck.html`)).status).toBe(404);
      expect((await open("/deck-view/nonsense/deck.html")).status).toBe(404);
      const swapped = await open(`/deck-view/${ticket}/other.html`);
      expect(await swapped.text()).toContain('data-id="intro"');
    });

    it("lets a ticket lapse", async () => {
      const { deck } = await setup();
      const { url } = await json(await ticketFor(deck.id, "final/deck.html"));
      const realNow = Date.now;
      Date.now = () => realNow() + 3 * 60_000;
      try {
        expect((await open(url)).status).toBe(404);
      } finally {
        Date.now = realNow;
      }
    });
  });
});
