import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EXPORT_EXCLUDED_DIRS, FactoryHome, TOOL_NAMES, compareTools, createUrlReference,
  createWorkspaceEntry, previewExport, recordEvent, saveProject } from "@factory/core";
import { afterEach, describe, expect, it } from "vitest";
import { LEFT_OUT_REASON, PART_LABEL, TOOL_LABEL, TOOL_STATE, canPin, exportFileName, parsePort, partLabel, sortParts } from "../src/settings-ui";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A home with something in every part of it that a real one fills, so the parts of a real export can be listed. */
async function fullHome(): Promise<FactoryHome> {
  const base = await mkdtemp(path.join(tmpdir(), "sf-web-settings-"));
  dirs.push(base);
  const home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
  await createUrlReference(home, { url: "https://example.com/", title: "Example" });
  await createWorkspaceEntry(home, { title: "Research", notes: "n" });
  await recordEvent(home, { type: "mission.dispatched", project: "acme-web", item: "i-1", data: {} });
  await mkdir(home.resolve("skills", "global", "frontend-design"), { recursive: true });
  await writeFile(home.resolve("skills", "global", "frontend-design", "SKILL.md"), "---\nname: frontend-design\n---\n");
  await mkdir(home.resolve("claude"), { recursive: true });
  await writeFile(home.resolve("claude", "CLAUDE.md"), "# rules\n");
  return home;
}

describe("partLabel", () => {
  it("falls back to the name for a part it does not know", () => {
    expect(partLabel("projects")).toEqual(PART_LABEL.projects);
    expect(partLabel("something-new")).toEqual({ title: "something-new", hint: "" });
  });

  it("has words for every part a real export has, so a folder added to the home shows up here as a failing test", async () => {
    const preview = await previewExport(await fullHome());
    const names = preview.parts.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(["factory.json", "config", "projects", "skills", "references", "workspace", "claude", "ledger"]));
    for (const name of names) {
      const label = partLabel(name);
      expect(label.title, name).not.toBe(name);
      expect(label.hint, name).not.toBe("");
    }
  });

  it("does not keep words for a part that no export has any more", async () => {
    const names = new Set((await previewExport(await fullHome())).parts.map((p) => p.name));
    for (const name of Object.keys(PART_LABEL)) expect(names.has(name), `${name} is labelled but a full home has no such part`).toBe(true);
  });

  it("gives a reason for exactly the folders the export leaves out, as the core lists them", () => {
    expect(Object.keys(LEFT_OUT_REASON).sort()).toEqual([...EXPORT_EXCLUDED_DIRS].sort());
    for (const name of EXPORT_EXCLUDED_DIRS) expect(LEFT_OUT_REASON[name]?.length, name).toBeGreaterThan(5);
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
  it("has a name for each tool the core tracks, in the order it tracks them", () => {
    expect(Object.keys(TOOL_LABEL)).toEqual([...TOOL_NAMES]);
    for (const name of TOOL_NAMES) expect(TOOL_LABEL[name].length, name).toBeGreaterThan(1);
    expect(new Set(Object.values(TOOL_LABEL)).size).toBe(TOOL_NAMES.length);
  });

  it("has words and a style for every state the core can produce, and for none it cannot", () => {
    const produced = new Set<string>();
    for (const pinned of [undefined, "1.0", "2.0"]) {
      for (const now of [null, "1.0"]) {
        for (const row of compareTools(pinned === undefined ? {} : { node: pinned }, { node: now, git: null, gh: null, claude: null, "no-mistakes": null, firstmate: null })) produced.add(row.state);
      }
    }
    expect([...produced].sort()).toEqual(["absent", "changed", "missing", "not-pinned", "same"]);
    expect(Object.keys(TOOL_STATE).sort()).toEqual([...produced].sort());
    for (const [state, look] of Object.entries(TOOL_STATE)) {
      expect(look.text.length, state).toBeGreaterThan(3);
      expect(look.cls, state).toMatch(/^badge-/);
    }
    // Words that say different things look different, so a person can tell a match from a change at a glance.
    expect(new Set(Object.values(TOOL_STATE).map((l) => l.text)).size).toBe(5);
    expect(TOOL_STATE.same.cls).not.toBe(TOOL_STATE.changed.cls);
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

describe("redeploy helpers", () => {
  const base = { supported: true, branch: "main", upstream: "origin/main", dirty: false, ahead: 0, behind: 0, job: null };

  it("explains each reason the button cannot be used, and allows a clean checkout", async () => {
    const { redeployBlocker } = await import("../src/settings-ui");
    expect(redeployBlocker(base, true)).toBeNull();
    expect(redeployBlocker({ ...base, supported: false }, true)).toMatch(/Not available/);
    expect(redeployBlocker({ ...base, branch: null }, false)).toMatch(/not on a branch/);
    expect(redeployBlocker({ ...base, dirty: true, behind: 2 }, true)).toMatch(/uncommitted/);
    expect(redeployBlocker({ ...base, dirty: true, ahead: 1, behind: 2 }, true)).toMatch(/uncommitted/);
    expect(redeployBlocker({ ...base, dirty: true, behind: 2 }, false)).toBeNull();
    // With nothing behind, a pull moves no file, so uncommitted work is not in its way.
    expect(redeployBlocker({ ...base, dirty: true }, true)).toBeNull();
    expect(redeployBlocker({ ...base, dirty: true, ahead: 3 }, true)).toBeNull();
    expect(redeployBlocker({ ...base, ahead: 1, behind: 2 }, true)).toMatch(/diverged/);
    expect(redeployBlocker({ ...base, ahead: 1, behind: 2 }, false)).toBeNull();
    expect(redeployBlocker({ ...base, upstream: null }, true)).toMatch(/does not track/);
    expect(redeployBlocker({ ...base, job: { state: "running" } }, false)).toMatch(/already running/);
  });

  it("words the drift from origin and short commits, and spots a new boot id", async () => {
    const { redeployDrift, shortCommit, hasRestarted } = await import("../src/settings-ui");
    expect(redeployDrift({ upstream: null, ahead: 0, behind: 0 })).toMatch(/Not tracking/);
    expect(redeployDrift({ upstream: "origin/main", ahead: 0, behind: 0 })).toBe("Up to date with origin/main");
    expect(redeployDrift({ upstream: "origin/main", ahead: 0, behind: 3 })).toBe("3 behind origin/main");
    expect(redeployDrift({ upstream: "origin/main", ahead: 2, behind: 0 })).toBe("2 ahead of origin/main");
    expect(redeployDrift({ upstream: "origin/main", ahead: 2, behind: 3 })).toBe("3 behind and 2 ahead of origin/main");
    expect(shortCommit("0123456789abcdef")).toBe("0123456");
    expect(shortCommit(null)).toBe("-");
    expect(hasRestarted("a", "b")).toBe(true);
    expect(hasRestarted("a", "a")).toBe(false);
    expect(hasRestarted("a", null)).toBe(false);
  });
});
