import type { AccountRow } from "@factory/core";
import { describe, expect, it } from "vitest";
import { itemUrl, loginExpiry, needsAttention, rowAction } from "../src/claude-ui";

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
