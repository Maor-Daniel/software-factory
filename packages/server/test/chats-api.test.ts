import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatService, FactoryHome } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
let base: string;
let app: ReturnType<typeof createApp>;
let home: FactoryHome;
let chats: ChatService;
let opened: string[];

// A stand-in for claude that answers at once, so no test of this API starts the real program.
const FAKE = `#!/usr/bin/env node
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "an answer", num_turns: 1, session_id: "s" }));
`;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-chats-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  const bin = path.join(base, "fake-claude");
  await writeFile(bin, FAKE);
  await chmod(bin, 0o755);
  opened = [];
  chats = new ChatService({ home, bin, platform: "darwin", open: async (f) => (opened.push(f), { code: 0 }) });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], supervisorStatus: () => null, chats });
});
afterEach(async () => {
  await chats.shutdown();
  await rm(base, { recursive: true, force: true });
});

async function raw(method: string, url: string, json?: unknown, opts: { authed?: boolean; host?: string } = {}) {
  return app.request(url, {
    method,
    headers: { host: opts.host ?? HOST, ...(opts.authed === false ? {} : { authorization: `Bearer ${TOKEN}` }), ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
}
async function call(method: string, url: string, json?: unknown, opts: { authed?: boolean; host?: string } = {}) {
  const res = await raw(method, url, json, opts);
  return { status: res.status, json: (await res.json()) as any };
}
async function idle(entry: string, id: string) {
  for (let i = 0; i < 200; i++) {
    const c = (await call("GET", `/api/workspace/${entry}/chats/${id}`)).json.chat;
    if (c.status === "idle") return c;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("chat did not finish");
}

describe("chats API", () => {
  it("needs the token and the right host on every route", async () => {
    for (const [m, u] of [
      ["GET", "/api/workspace/n-00000000/chats"],
      ["POST", "/api/workspace/n-00000000/chats"],
      ["GET", "/api/workspace/n-00000000/chats/c-00000000"],
      ["POST", "/api/workspace/n-00000000/chats/c-00000000/messages"],
      ["POST", "/api/workspace/n-00000000/chats/c-00000000/cancel"],
      ["DELETE", "/api/workspace/n-00000000/chats/c-00000000"],
      ["POST", "/api/workspace/n-00000000/terminal"],
    ] as const) {
      expect((await call(m, u, undefined, { authed: false })).status, `${m} ${u}`).toBe(401);
      expect((await call(m, u, undefined, { host: "evil.example" })).status, `${m} ${u}`).toBe(403);
    }
  });

  it("sets a working folder, chats in it, and opens Claude Code there", async () => {
    const folder = path.join(base, "project");
    await mkdir(folder);
    const entry = (await call("POST", "/api/workspace", { title: "Research" })).json.entry;
    expect(entry.kind).toBeUndefined();

    expect((await call("PUT", `/api/workspace/${entry.id}`, { directory: path.join(base, "nope") })).status).toBe(400);
    const set = (await call("PUT", `/api/workspace/${entry.id}`, { directory: folder })).json.entry;
    expect(set.directory).toMatch(/project$/);

    const made = await call("POST", `/api/workspace/${entry.id}/chats`, {});
    expect(made.status).toBe(201);
    const sent = await call("POST", `/api/workspace/${entry.id}/chats/${made.json.chat.id}/messages`, { text: "Hello" });
    expect(sent.status).toBe(202);
    expect(sent.json.chat.status).toBe("running");
    const done = await idle(entry.id, made.json.chat.id);
    expect(done.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant"]);
    expect(done.messages[1].text).toBe("an answer");
    expect((await call("GET", `/api/workspace/${entry.id}/chats`)).json.chats).toHaveLength(1);

    const term = await call("POST", `/api/workspace/${entry.id}/terminal`, { chat: made.json.chat.id });
    expect(term.status).toBe(200);
    expect(term.json).toMatchObject({ opened: true, directory: set.directory });
    expect(term.json.command).toContain(`--resume ${done.session_id}`);
    expect(opened).toHaveLength(1);

    expect((await call("DELETE", `/api/workspace/${entry.id}/chats/${made.json.chat.id}`)).status).toBe(200);
    expect((await call("GET", `/api/workspace/${entry.id}/chats`)).json.chats).toEqual([]);
  });

  it("answers with clear errors: no entry, no chat, bad message, no folder for the terminal, and a deleted entry takes its chats", async () => {
    expect((await call("GET", "/api/workspace/n-00000000/chats")).status).toBe(404);
    const entry = (await call("POST", "/api/workspace", { title: "Research" })).json.entry;
    expect((await call("GET", `/api/workspace/${entry.id}/chats/c-00000000`)).status).toBe(404);
    const chat = (await call("POST", `/api/workspace/${entry.id}/chats`, {})).json.chat;
    expect((await call("POST", `/api/workspace/${entry.id}/chats/${chat.id}/messages`, { text: "  " })).status).toBe(400);
    expect((await call("POST", `/api/workspace/${entry.id}/chats/${chat.id}/messages`, { nope: 1 })).status).toBe(400);
    expect((await call("POST", `/api/workspace/${entry.id}/chats/${chat.id}/cancel`)).status).toBe(409);
    const term = await call("POST", `/api/workspace/${entry.id}/terminal`, {});
    expect(term.status).toBe(400);
    expect(term.json.error).toMatch(/working folder/);

    expect((await call("DELETE", `/api/workspace/${entry.id}`)).status).toBe(200);
    expect((await call("GET", `/api/workspace/${entry.id}/chats`)).status).toBe(404);
  });
});
