import { describe, expect, it } from "vitest";
import { LEFT_OUT_REASON, PART_LABEL, TOOL_LABEL, TOOL_STATE, canPin, exportFileName, parsePort, partLabel, sortParts } from "../src/settings-ui";

describe("partLabel", () => {
  it("explains each part a bundle holds, and falls back to the name for one it does not know", () => {
    expect(partLabel("projects").title).toBe("Projects and work items");
    expect(partLabel("projects").hint).toContain("written by agents");
    expect(partLabel("something-new")).toEqual({ title: "something-new", hint: "" });
    for (const name of ["factory.json", "config", "projects", "skills", "references", "claude", "ledger"]) expect(PART_LABEL[name]?.title, name).toBeTruthy();
  });

  it("gives a reason for every folder that is left out", () => {
    for (const name of [".cache", ".secret", ".tools", ".local"]) expect(LEFT_OUT_REASON[name], name).toBeTruthy();
  });
});

describe("sortParts", () => {
  it("puts the parts in the order a person thinks of them, with unknown ones last and by name", () => {
    const names = ["skills", "zzz", "claude", "aaa", "ledger", "references", "projects", "config", "factory.json"];
    expect(sortParts(names.map((name) => ({ name }))).map((p) => p.name)).toEqual(["factory.json", "config", "projects", "skills", "references", "claude", "ledger", "aaa", "zzz"]);
  });

  it("does not change the list it is given", () => {
    const parts = [{ name: "skills" }, { name: "config" }];
    sortParts(parts);
    expect(parts.map((p) => p.name)).toEqual(["skills", "config"]);
  });
});

describe("tools", () => {
  it("names each tool and each state", () => {
    expect(Object.keys(TOOL_LABEL)).toEqual(["node", "git", "gh", "claude", "no-mistakes", "firstmate"]);
    expect(Object.keys(TOOL_STATE).sort()).toEqual(["absent", "changed", "missing", "not-pinned", "same"]);
  });

  it("offers to pin when something is not recorded or has moved, and not when everything is settled", () => {
    expect(canPin([{ state: "same" }, { state: "absent" }])).toBe(false);
    expect(canPin([{ state: "same" }, { state: "not-pinned" }])).toBe(true);
    expect(canPin([{ state: "changed" }])).toBe(true);
    // A tool that is pinned and gone is not fixed by pinning, because there is nothing to record.
    expect(canPin([{ state: "missing" }])).toBe(false);
  });
});

describe("exportFileName", () => {
  it("has the date and time in it and ends in .tar.gz", () => {
    expect(exportFileName(new Date("2026-11-25T17:40:12.345Z"))).toBe("software-factory-2026-11-25-17-40-12.tar.gz");
  });
});

describe("parsePort", () => {
  it("takes a whole number from 1024 to 65535 and nothing else", () => {
    expect(parsePort("4400")).toBe(4400);
    expect(parsePort(" 65535 ")).toBe(65535);
    expect(parsePort("1024")).toBe(1024);
    for (const bad of ["", "80", "1023", "65536", "44.5", "-4400", "4400x", "0x1130", "１２３４"]) expect(parsePort(bad), bad).toBeNull();
  });
});
