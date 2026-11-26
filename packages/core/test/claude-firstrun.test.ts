import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { claudeFirstRunDone, claudeGlobalFile } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

describe("claudeGlobalFile", () => {
  it("is in the folder CLAUDE_CONFIG_DIR names when it is set, and in the home folder otherwise", () => {
    expect(claudeGlobalFile({ CLAUDE_CONFIG_DIR: "/cfg/claude", HOME: "/Users/me" })).toBe("/cfg/claude/.claude.json");
    expect(claudeGlobalFile({ HOME: "/Users/me" })).toBe("/Users/me/.claude.json");
    expect(claudeGlobalFile({ CLAUDE_CONFIG_DIR: "", HOME: "/Users/me" })).toBe("/Users/me/.claude.json");
  });

  it("makes a relative folder absolute, and falls back to the real home folder when HOME is not given", () => {
    expect(path.isAbsolute(claudeGlobalFile({ CLAUDE_CONFIG_DIR: "relative/dir" }))).toBe(true);
    expect(claudeGlobalFile({})).toBe(path.join(homedir(), ".claude.json"));
    expect(claudeGlobalFile({ HOME: "" })).toBe(path.join(homedir(), ".claude.json"));
  });
});

describe("claudeFirstRunDone", () => {
  async function home(text: string | null) {
    const dir = await tempDir();
    if (text !== null) await writeFile(path.join(dir, ".claude.json"), text);
    return { HOME: dir };
  }

  it("is true only when the flag is the boolean true", async () => {
    expect(await claudeFirstRunDone(await home(JSON.stringify({ hasCompletedOnboarding: true })))).toBe(true);
    for (const text of [JSON.stringify({ hasCompletedOnboarding: false }), JSON.stringify({ hasCompletedOnboarding: "true" }), JSON.stringify({ hasCompletedOnboarding: 1 }), "{}", "[]", "null", "7", "not json", ""]) {
      expect(await claudeFirstRunDone(await home(text)), text).toBe(false);
    }
  });

  it("is false when there is no file, and when the folder is not there either", async () => {
    expect(await claudeFirstRunDone(await home(null))).toBe(false);
    expect(await claudeFirstRunDone({ HOME: "/nonexistent/folder/for/test" })).toBe(false);
  });

  it("reads the file in the folder CLAUDE_CONFIG_DIR names, and not the one in the home folder", async () => {
    const { HOME } = await home(JSON.stringify({ hasCompletedOnboarding: true }));
    const dir = await tempDir();
    await mkdir(path.join(dir, "cfg"));
    expect(await claudeFirstRunDone({ HOME, CLAUDE_CONFIG_DIR: path.join(dir, "cfg") })).toBe(false);
    await writeFile(path.join(dir, "cfg", ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
    expect(await claudeFirstRunDone({ HOME: "/nonexistent/folder/for/test", CLAUDE_CONFIG_DIR: path.join(dir, "cfg") })).toBe(true);
  });

  it("is true for a large file whose flag is somewhere among a lot of other things", async () => {
    const big = { projects: Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`/p/${i}`, { allowedTools: [], history: ["x".repeat(200)] }])), hasCompletedOnboarding: true };
    expect(await claudeFirstRunDone(await home(JSON.stringify(big)))).toBe(true);
  });
});
