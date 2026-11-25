import type { AccountRow } from "@factory/core";
import { describe, expect, it } from "vitest";
import { itemUrl, loginExpiry, needsAttention, patchLines, rowAction } from "../src/claude-ui";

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
