import { describe, expect, it } from "vitest";
import { classify, looksLikeChat } from "../src";

const head = (text: string) => Buffer.from(text);

describe("classify", () => {
  it.each([
    ["deck.pptx", "Presentations"],
    ["Talk.KEY", "Presentations"],
    ["report.pdf", "Documents"],
    ["notes.md", "Documents"],
    ["budget.xlsx", "Spreadsheets"],
    ["rows.csv", "Spreadsheets"],
    ["main.ts", "Code"],
    ["script.py", "Code"],
    ["photo.JPG", "Images"],
    ["clip.mov", "Media"],
    ["backup.tar.gz", "Archives"],
    ["config.yaml", "Data"],
    ["mystery.xyz", "Other"],
    ["Makefile", "Other"],
  ])("puts %s in %s", (name, category) => {
    expect(classify(name, null).category).toBe(category);
  });

  it("recognises a saved conversation by what is said in it", () => {
    expect(classify("session.md", head("# Title\n\n**Human:** hello\n\n**Assistant:** hi there"))).toMatchObject({ category: "Chats" });
    expect(classify("export.json", head('{"chat_messages":[{"sender":"human"}]}'))).toMatchObject({ category: "Chats" });
    expect(classify("export.json", head('{"mapping":{"a":{"message":{"author":{"role":"user"}}}}}'))).toMatchObject({ category: "Chats" });
  });

  it("does not take ordinary text for a conversation", () => {
    expect(looksLikeChat("readme.md", head("# Project\n\nThe user guide is below."))).toBe(false);
    expect(looksLikeChat("chat-notes.md", head("Plans for the week"))).toBe(false);
    expect(looksLikeChat("data.json", head('{"messages": 3}'))).toBe(false);
    expect(looksLikeChat("main.ts", head("Human: x\nAssistant: y"))).toBe(false);
  });
});
