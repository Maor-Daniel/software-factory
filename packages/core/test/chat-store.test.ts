import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FactoryHome,
  appendMessage,
  createConversation,
  deleteConversation,
  deriveTitle,
  exportHome,
  getConversation,
  isConversationId,
  listConversations,
  previewExport,
  readInstructions,
  readMessages,
  writeInstructions,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

async function home() {
  const base = await tempDir("sf-chat-store-");
  return { base, home: await FactoryHome.init(path.join(base, "home")) };
}

describe("conversations", () => {
  it("round trips, lists and deletes", async () => {
    const { home: h } = await home();
    const meta = await createConversation(h, { prompt: "Explain CRDTs\nin depth", project: null, tools: "none" });
    expect(meta.title).toBe("Explain CRDTs");
    await appendMessage(h, meta.id, { role: "user", text: "hi", at: "now" });
    expect(await readMessages(h, meta.id)).toEqual([{ role: "user", text: "hi", at: "now" }]);
    expect((await listConversations(h)).map((m) => m.id)).toEqual([meta.id]);
    await deleteConversation(h, meta.id);
    expect(await listConversations(h)).toEqual([]);
    await expect(getConversation(h, meta.id)).rejects.toMatchObject({ code: "chat-not-found" });
  });

  it("refuses ids that are not ours, so a path cannot escape", async () => {
    const { home: h } = await home();
    for (const id of ["../../factory.json", "..", "a/b", "", "not-a-uuid"]) {
      expect(isConversationId(id)).toBe(false);
      await expect(getConversation(h, id)).rejects.toMatchObject({ code: "chat-not-found" });
      await expect(deleteConversation(h, id)).rejects.toMatchObject({ code: "chat-not-found" });
    }
  });

  it("skips a damaged record rather than failing the list", async () => {
    const { home: h } = await home();
    const ok = await createConversation(h, { prompt: "ok", project: null, tools: "read-only" });
    const bad = "11111111-1111-1111-1111-111111111111";
    await mkdir(h.resolve(".local", "chat", "conversations", bad), { recursive: true });
    await import("node:fs/promises").then((fs) => fs.writeFile(h.resolve(".local", "chat", "conversations", bad, "meta.json"), "{not json"));
    expect((await listConversations(h)).map((m) => m.id)).toEqual([ok.id]);
  });

  it("derives short titles", () => {
    expect(deriveTitle("   ")).toBe("New chat");
    expect(deriveTitle("x".repeat(100))).toHaveLength(60);
    expect(deriveTitle("x".repeat(100)).endsWith("...")).toBe(true);
  });
});

describe("chat instructions", () => {
  it("are empty until written, and read back as written", async () => {
    const { home: h } = await home();
    expect(await readInstructions(h)).toBe("");
    await writeInstructions(h, "Be concise.\n");
    expect(await readInstructions(h)).toBe("Be concise.\n");
  });

  it("refuse a secret, and write nothing", async () => {
    const { home: h } = await home();
    await expect(writeInstructions(h, `key is ghp_${"A".repeat(36)}`)).rejects.toMatchObject({ code: "chat-blocked" });
    expect(await readInstructions(h)).toBe("");
  });

  it("refuse text that is too long", async () => {
    const { home: h } = await home();
    await expect(writeInstructions(h, "x".repeat(100_001))).rejects.toMatchObject({ code: "chat-invalid" });
  });

  it("travel with an export, while conversations stay on this machine", async () => {
    const { base, home: h } = await home();
    await writeInstructions(h, "Be concise.\n");
    const meta = await createConversation(h, { prompt: "private", project: null, tools: "none" });
    await appendMessage(h, meta.id, { role: "user", text: `my key ${"ghp_" + "B".repeat(36)}`, at: "now" });
    const preview = await previewExport(h);
    expect(preview.parts.map((p) => p.name)).toContain("chat");
    expect(preview.findings).toEqual([]);
    expect(preview.left_out).toContain(".local");
    const out = path.join(base, "out.tar.gz");
    await exportHome(h, { out });
    expect((await readFile(out)).length).toBeGreaterThan(0);
  });
});
