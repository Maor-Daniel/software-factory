import { type AccountRow, itemRef } from "@factory/core";
import { describe, expect, it } from "vitest";
import { NEW_FILE_STARTER, itemUrl, loginExpiry, needsAttention, newFileNameProblem, newFileWhere, patchLines, rowAction } from "../src/claude-ui";

const row = (over: Partial<AccountRow>): AccountRow => ({
  id: "agent:a",
  kind: "agent",
  name: "a",
  source: "factory",
  state: "in-sync",
  description: null,
  problems: [],
  warnings: [],
  note: null,
  inStore: true,
  installed: true,
  targetPath: "/x/agents/a.md",
  bytes: 10,
  actions: ["edit"],
  ...over,
});

describe("rowAction", () => {
  it("offers adopt for a file the factory does not carry, and install or update for one that is not in the account or is behind", () => {
    expect(rowAction(row({ source: "unmanaged", state: null, actions: ["adopt"] }))).toEqual({ action: "adopt", label: "Adopt" });
    expect(rowAction(row({ state: "missing", actions: ["edit", "install", "delete"] }))).toEqual({ action: "install", label: "Install" });
    expect(rowAction(row({ state: "outdated", actions: ["edit", "install"] }))).toEqual({ action: "install", label: "Update" });
    expect(rowAction(row({ state: "in-sync", installed: false, actions: ["edit", "install"] }))).toEqual({ action: "install", label: "Track" });
  });

  it("sends anything that was edited on either side to a review, because every way out replaces something", () => {
    expect(rowAction(row({ state: "drift", actions: ["edit", "overwrite", "pull", "uninstall"] }))).toEqual({ action: "review", label: "Review" });
    expect(rowAction(row({ state: "foreign-copy", actions: ["edit", "overwrite", "pull", "delete"] }))).toEqual({ action: "review", label: "Review" });
  });

  it("offers nothing for a file that is in sync, blocked or linked", () => {
    expect(rowAction(row({ state: "in-sync", actions: ["edit", "uninstall"] }))).toBeNull();
    expect(rowAction(row({ state: "blocked", actions: ["edit", "delete"] }))).toBeNull();
    expect(rowAction(row({ source: "linked", state: null, actions: [] }))).toBeNull();
  });
});

describe("helpers", () => {
  it("counts the files that need a look", () => {
    expect(needsAttention([row({}), row({ state: "drift" }), row({ state: "outdated" }), row({ state: "missing" }), row({ state: "conflict" })])).toBe(3);
  });

  it("formats a login expiry, and keeps text it cannot read", () => {
    expect(loginExpiry(null)).toBeNull();
    expect(loginExpiry("soon")).toBe("soon");
    expect(loginExpiry("2027-01-01T00:00:00Z")).toMatch(/\d/);
  });

  it("encodes ids for a URL, because they contain a colon and a slash", () => {
    expect(itemUrl("command:frontend/test")).toBe("/api/claude/item?id=command%3Afrontend%2Ftest");
  });
});

describe("patchLines", () => {
  const HEAD = "===================================================================\n--- account/commands/ship.md\n+++ factory/commands/ship.md\n";

  it("drops the file headers and keeps every line of every hunk, coloured by its first character", () => {
    const patch = `${HEAD}@@ -1,3 +1,3 @@\n keep\n-old line\n+new line\n tail\n`;
    expect(patchLines(patch)).toEqual([
      { text: "@@ -1,3 +1,3 @@", kind: "hunk" },
      { text: " keep", kind: "context" },
      { text: "-old line", kind: "del" },
      { text: "+new line", kind: "add" },
      { text: " tail", kind: "context" },
    ]);
  });

  it("keeps a removed line that starts with '-- ' and an added line that starts with '++ ', which look like file headers", () => {
    // A SQL or Lua comment removed from the account's file, and a line that begins with "++ " added in the factory's copy.
    const patch = `${HEAD}@@ -1,2 +1,2 @@\n----- note about the schema\n--- a markdown rule\n+++ added with plus signs\n+++++ banner\n context\n`;
    const lines = patchLines(patch);
    expect(lines.map((l) => [l.text, l.kind])).toEqual([
      ["@@ -1,2 +1,2 @@", "hunk"],
      ["----- note about the schema", "del"],
      ["--- a markdown rule", "del"],
      ["+++ added with plus signs", "add"],
      ["+++++ banner", "add"],
      [" context", "context"],
    ]);
  });

  it("keeps several hunks, a blank context line and the no-newline marker", () => {
    const patch = `${HEAD}@@ -1,2 +1,2 @@\n-a\n+b\n \n@@ -9,2 +9,2 @@\n-x\n+y\n\\ No newline at end of file\n`;
    expect(patchLines(patch).map((l) => l.kind)).toEqual(["hunk", "del", "add", "context", "hunk", "del", "add", "context"]);
    expect(patchLines(patch).at(-1)?.text).toBe("\\ No newline at end of file");
  });

  it("shows nothing for a diff with no hunk", () => {
    expect(patchLines("")).toEqual([]);
    expect(patchLines(HEAD)).toEqual([]);
  });
});

describe("naming a new agent or command", () => {
  const agents = ["", "test-writer", "a", "A1", "x".repeat(100), "x".repeat(101), "has space", "a/b", "../x", ".hidden", "-dash", "_under", "名前", "dots.in.name", "tab\tname"];
  const commands = [...agents, "frontend/test", "a/b/c/d", "a/b/c/d/e", "a//b", "/abs", "a/", "a/.b", "a/../b", "a/ b"];

  it("agrees with the factory's own rule on every name, so the form never allows what the server refuses", () => {
    const accepted = (kind: "agent" | "command", name: string) => {
      try {
        itemRef(kind, name);
        return true;
      } catch {
        return false;
      }
    };
    for (const name of agents) expect(newFileNameProblem("agent", name) === null, JSON.stringify(name)).toBe(name === "" || accepted("agent", name));
    for (const name of commands) expect(newFileNameProblem("command", name) === null, JSON.stringify(name)).toBe(name === "" || accepted("command", name));
  });

  it("needs no name for CLAUDE.md, and says what to do for the others, in words", () => {
    expect(newFileNameProblem("claude-md", "anything at all")).toBeNull();
    expect(newFileNameProblem("agent", "a/b")).toContain("one word");
    expect(newFileNameProblem("agent", "has space")).toContain("dashes");
    expect(newFileNameProblem("command", "a/b/c/d/e")).toContain("four folders");
    expect(newFileNameProblem("command", "a//b")).toContain("empty part");
    expect(newFileNameProblem("command", "a/.b")).toContain("start with a letter or a digit");
    expect(newFileNameProblem("command", "a/b c")).toContain("dashes");
    expect(newFileNameProblem("command", "a/b$")).toContain("letters, digits");
  });

  it("says where the file will be, the same place the factory puts it", () => {
    expect(newFileWhere("agent", "test-writer")).toBe(itemRef("agent", "test-writer").rel);
    expect(newFileWhere("command", "frontend/test")).toBe(itemRef("command", "frontend/test").rel);
    expect(newFileWhere("claude-md", "")).toBe(itemRef("claude-md", "").rel);
    expect(newFileWhere("agent", "")).toBe("agents/name.md");
  });

  it("starts each kind with a shape to fill in, ending in a line break", () => {
    for (const kind of ["agent", "command", "claude-md"] as const) {
      expect(NEW_FILE_STARTER[kind].length).toBeGreaterThan(20);
      expect(NEW_FILE_STARTER[kind].endsWith("\n")).toBe(true);
    }
    expect(NEW_FILE_STARTER.command).toContain("$ARGUMENTS");
    expect(NEW_FILE_STARTER["claude-md"]).toMatch(/^# /);
  });
});
