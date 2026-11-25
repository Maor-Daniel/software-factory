import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FactoryHome, TOOL_NAMES, compareTools, describeDrift, detectTools, parseVersion, pinTools, runDoctor, toolReport } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

/** A folder of stand-in programs that print what the real ones print, so no real tool is ever run. */
async function standIns(versions: Record<string, string>): Promise<string> {
  const bin = await tempDir("sf-bin-");
  for (const [name, text] of Object.entries(versions)) {
    const file = path.join(bin, name);
    // printf is built into sh, so these work with nothing but their own folder on the PATH.
    const lines = text.split("\n").map((l) => `'${l.replace(/'/g, "'\\''")}'`);
    await writeFile(file, `#!/bin/sh\nprintf '%s\\n' ${lines.join(" ")}\n`);
    await chmod(file, 0o755);
  }
  return bin;
}

const REAL_LOOKING = {
  git: "git version 2.54.0",
  gh: "gh version 2.103.3 (2026-10-30)\nhttps://github.com/cli/cli/releases/tag/v2.103.3",
  claude: "2.1.140 (Claude Code)",
  "no-mistakes": "no-mistakes version v1.111.0 (unknown) unknown",
};

async function newHome(): Promise<FactoryHome> {
  return FactoryHome.init(path.join(await tempDir(), "home"));
}

describe("parseVersion", () => {
  it("takes the version from what each tool prints, from the first line only", () => {
    expect(parseVersion(REAL_LOOKING.git)).toBe("2.54.0");
    expect(parseVersion(REAL_LOOKING.gh)).toBe("2.103.3");
    expect(parseVersion(REAL_LOOKING.claude)).toBe("2.1.140");
    expect(parseVersion(REAL_LOOKING["no-mistakes"])).toBe("1.111.0");
    expect(parseVersion("tool 3.0.0-rc.1+build5 extra")).toBe("3.0.0-rc.1+build5");
    expect(parseVersion("\n\nv4.2\nsecond 9.9.9")).toBe("4.2");
  });

  it("says nothing when there is no version in it", () => {
    expect(parseVersion("")).toBeNull();
    expect(parseVersion("unknown")).toBeNull();
    expect(parseVersion("banner\nversion 1.2.3")).toBeNull();
  });
});

describe("detectTools", () => {
  it("reads the version of each tool that is installed, and null for the ones that are not", async () => {
    const bin = await standIns({ git: REAL_LOOKING.git, claude: REAL_LOOKING.claude });
    const now = await detectTools(undefined, { env: { PATH: bin } });
    expect(now).toEqual({ node: process.versions.node, git: "2.54.0", gh: null, claude: "2.1.140", "no-mistakes": null, firstmate: null });
  });

  it("is null for a tool that exits with an error, even when what it printed has a number in it", async () => {
    const bin = await tempDir("sf-bin-");
    await writeFile(path.join(bin, "gh"), "#!/bin/sh\necho boom >&2\nexit 3\n");
    await writeFile(path.join(bin, "claude"), "#!/bin/sh\nprintf '%s\\n' 'error: cannot start 9.9.9'\nexit 1\n");
    for (const name of ["gh", "claude"]) await chmod(path.join(bin, name), 0o755);
    const now = await detectTools(undefined, { env: { PATH: bin } });
    expect(now.gh).toBeNull();
    expect(now.claude).toBeNull();
  });

  it("reads firstmate's commit from its clone, and nothing when there is no clone", async () => {
    const home = await newHome();
    const bin = await standIns({ git: "#unused" });
    // A git that answers rev-parse the way real git does.
    await writeFile(path.join(bin, "git"), `#!/bin/sh\nif [ "$3" = "rev-parse" ]; then echo 2f000eb4a1b2; else echo "git version 2.54.0"; fi\n`);
    await chmod(path.join(bin, "git"), 0o755);

    expect((await detectTools(home, { env: { PATH: bin } })).firstmate).toBeNull();
    await mkdir(home.resolve(".tools", "firstmate", ".git"), { recursive: true });
    expect((await detectTools(home, { env: { PATH: bin } })).firstmate).toBe("2f000eb4a1b2");
    // Something that is not a commit id is not taken as one.
    await writeFile(path.join(bin, "git"), `#!/bin/sh\nif [ "$3" = "rev-parse" ]; then echo "not a sha"; else echo "git version 2.54.0"; fi\n`);
    expect((await detectTools(home, { env: { PATH: bin } })).firstmate).toBeNull();
  });
});

describe("compareTools", () => {
  const now = { node: "26.10.0", git: "2.54.0", gh: null, claude: "2.1.140", "no-mistakes": "1.112.0", firstmate: null };
  it("tells the five states apart", () => {
    const rows = compareTools({ node: "26.10.0", claude: "2.0.0", gh: "2.100.0", firstmate: "abc1234" }, now);
    const state = Object.fromEntries(rows.map((r) => [r.name, r.state]));
    expect(state).toEqual({ node: "same", git: "not-pinned", gh: "missing", claude: "changed", "no-mistakes": "not-pinned", firstmate: "missing" });
    expect(compareTools({}, { ...now, git: null }).find((r) => r.name === "git")?.state).toBe("absent");
  });

  it("has one row for each tool, in a fixed order", () => {
    expect(compareTools({}, now).map((r) => r.name)).toEqual([...TOOL_NAMES]);
  });
});

describe("describeDrift", () => {
  const now = { node: "26.10.0", git: "2.54.0", gh: "2.103.3", claude: "2.1.140", "no-mistakes": "1.111.0", firstmate: null };
  it("passes when nothing is pinned, and says how to pin", () => {
    expect(describeDrift(compareTools({}, now))).toMatchObject({ status: "pass", detail: expect.stringContaining("factory tools pin") });
  });
  it("passes when every pinned tool matches", () => {
    expect(describeDrift(compareTools({ node: "26.10.0", git: "2.54.0" }, now))).toEqual({ status: "pass", detail: "2 pinned tools match" });
    expect(describeDrift(compareTools({ node: "26.10.0" }, now)).detail).toBe("1 pinned tool match");
  });
  it("warns with the pinned and the present version of each tool that moved, and of one that is gone", () => {
    const res = describeDrift(compareTools({ "no-mistakes": "1.110.0", gh: "2.103.3", firstmate: "2f000eb4a1b2" }, now));
    expect(res.status).toBe("warn");
    expect(res.detail).toContain("no-mistakes is 1.111.0, pinned 1.110.0");
    expect(res.detail).toContain("firstmate 2f000eb4a1b2 is not installed");
    expect(res.detail).not.toContain("gh");
  });
});

describe("pinning", () => {
  it("writes the versions in use into factory.json, where an export and a later open find them", async () => {
    const home = await newHome();
    const bin = await standIns({ git: REAL_LOOKING.git, "no-mistakes": REAL_LOOKING["no-mistakes"] });
    const rows = await pinTools(home, { env: { PATH: bin } });

    expect(rows.find((r) => r.name === "no-mistakes")).toMatchObject({ pinned: "1.111.0", now: "1.111.0", state: "same" });
    expect(home.manifest.tools).toEqual({ node: process.versions.node, git: "2.54.0", "no-mistakes": "1.111.0" });
    expect(JSON.parse(await readFile(home.resolve("factory.json"), "utf8")).tools).toEqual(home.manifest.tools);
    expect((await FactoryHome.open(home.root)).manifest.tools).toEqual(home.manifest.tools);
    expect(JSON.parse(await readFile(home.resolve("factory.json"), "utf8"))).toMatchObject({ id: home.manifest.id, schema_version: 1 });
  });

  it("keeps what was pinned for a tool that is not installed on this machine, and notices when one moved", async () => {
    const home = await newHome();
    await home.setTools({ gh: "2.100.0", "no-mistakes": "1.100.0" });
    const bin = await standIns({ "no-mistakes": REAL_LOOKING["no-mistakes"] });

    const before = await toolReport(home, { env: { PATH: bin } });
    expect(before.find((r) => r.name === "gh")?.state).toBe("missing");
    expect(before.find((r) => r.name === "no-mistakes")?.state).toBe("changed");

    await pinTools(home, { env: { PATH: bin } });
    expect(home.manifest.tools.gh).toBe("2.100.0");
    expect(home.manifest.tools["no-mistakes"]).toBe("1.111.0");
    expect((await toolReport(home, { env: { PATH: bin } })).find((r) => r.name === "no-mistakes")?.state).toBe("same");
  });
});

describe("doctor", () => {
  it("includes the drift check, and warns when a pinned tool is not what is installed", async () => {
    const home = await newHome();
    const first = (await runDoctor(home)).find((r) => r.id === "pinned-tools");
    expect(first).toMatchObject({ status: "pass" });

    await home.setTools({ node: "1.0.0" });
    const moved = (await runDoctor(home)).find((r) => r.id === "pinned-tools");
    expect(moved?.status).toBe("warn");
    expect(moved?.detail).toContain(`node is ${process.versions.node}, pinned 1.0.0`);
    // Without a home there is nothing pinned to compare with.
    expect((await runDoctor()).some((r) => r.id === "pinned-tools")).toBe(false);
  });
});
