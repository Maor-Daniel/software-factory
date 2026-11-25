import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { FactoryHome, addReference, createItem, saveProject } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli";

const sh = promisify(execFile);

let base: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-cli-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, env);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("factory CLI", () => {
  it("init, then init again fails cleanly", async () => {
    const home = path.join(base, "home");
    const first = await cli(["init", "--home", home]);
    expect(first.code).toBe(0);
    expect(first.out).toContain("Created factory");
    const second = await cli(["init", "--home", home]);
    expect(second.code).toBe(1);
    expect(second.err).toContain("already exists");
  });

  it("uses FACTORY_HOME when --home is not given", async () => {
    const home = path.join(base, "from-env");
    expect((await cli(["init"], { FACTORY_HOME: home })).code).toBe(0);
    expect((await stat(path.join(home, "factory.json"))).isFile()).toBe(true);
  });

  it("export then import moves a factory to another folder", async () => {
    const home = path.join(base, "home");
    await cli(["init", "--home", home]);
    const opened = await FactoryHome.open(home);
    await saveProject(opened, { name: "acme-web", remote: "git@github.com:acme/web.git" });

    const bundle = path.join(base, "bundle.tar.gz");
    const exported = await cli(["export", "--home", home, "--out", bundle]);
    expect(exported.code).toBe(0);
    expect(exported.out).toContain("Exported");

    const target = path.join(base, "other-machine");
    const imported = await cli(["import", bundle, "--home", target]);
    expect(imported.code).toBe(0);
    expect(imported.out).toContain("acme-web");

    const reindexed = await cli(["reindex", "--home", target]);
    expect(reindexed.out).toBe("Indexed 1 projects, 0 references, 0 events");
  });

  it("export refuses a home with a secret in it and explains how to proceed", async () => {
    const home = path.join(base, "home");
    await cli(["init", "--home", home]);
    const opened = await FactoryHome.open(home);
    await addReference(opened, {
      id: "ref-0001",
      kind: "site",
      title: "x",
      url: "https://example.com",
      note: `key ${"AKIA"}ABCDEFGHIJKLMNOP`,
      captured_at: "2026-01-01T00:00:00Z",
    });
    const bundle = path.join(base, "bundle.tar.gz");
    const result = await cli(["export", "--home", home, "--out", bundle]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("references/index.jsonl:1 (aws-access-key-id)");
    expect(result.err).toContain("--allow-secrets");
    expect(result.err).not.toContain("ABCDEFGHIJKLMNOP");
    await expect(stat(bundle)).rejects.toThrow();

    expect((await cli(["export", "--home", home, "--out", bundle, "--allow-secrets"])).code).toBe(0);
  });

  it("import needs a bundle and a clean target", async () => {
    expect((await cli(["import", "--home", path.join(base, "t")])).code).toBe(2);
    const junk = path.join(base, "junk.tar.gz");
    await writeFile(junk, "nope");
    const bad = await cli(["import", junk, "--home", path.join(base, "t")]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("Could not read bundle");
  });

  it("doctor prints a table or JSON and works before a home exists", async () => {
    const home = path.join(base, "nothing-here");
    const json = await cli(["doctor", "--home", home, "--json"]);
    const results = JSON.parse(json.out) as { id: string; status: string }[];
    expect(results.map((r) => r.id)).toEqual(expect.arrayContaining(["node", "git"]));
    expect(results.some((r) => r.id === "firstmate")).toBe(false); // needs a home to look in

    const table = await cli(["doctor", "--home", home]);
    expect(table.out).toMatch(/ok\s+node/);
  });

  it("reports usage errors with exit code 2", async () => {
    expect((await cli([])).code).toBe(2);
    expect((await cli(["bogus"])).code).toBe(2);
    expect((await cli(["serve", "--port", "99999", "--home", path.join(base, "x")])).code).toBe(1); // no home yet
    expect((await cli(["--nope"])).code).toBe(2);
    expect((await cli(["--help"])).code).toBe(0);
  });

  describe("projects and skills", () => {
    const md = (name: string) => `---\nname: ${name}\ndescription: Does a thing\n---\n`;

    async function setup() {
      const home = path.join(base, "home");
      const claude = path.join(base, "claude");
      const env = { CLAUDE_CONFIG_DIR: claude };
      await cli(["init", "--home", home]);
      await mkdir(path.join(claude, "skills", "lavish"), { recursive: true });
      await writeFile(path.join(claude, "skills", "lavish", "SKILL.md"), md("lavish"));
      return { home, claude, env };
    }

    it("registers a project and lists it", async () => {
      const { home, env } = await setup();
      const repo = path.join(base, "code", "acme-web");
      await mkdir(repo, { recursive: true });
      await sh("git", ["-C", repo, "init", "-q", "-b", "main"]);
      await sh("git", ["-C", repo, "remote", "add", "origin", "git@github.com:acme/web.git"]);

      const added = await cli(["project", "add", repo, "--home", home], env);
      expect(added.code).toBe(0);
      expect(added.out).toBe("Registered acme-web (git@github.com:acme/web.git, default branch main)");

      const listed = await cli(["project", "list", "--home", home], env);
      expect(listed.out).toContain("acme-web");
      expect(listed.out).toContain("git@github.com:acme/web.git");

      expect((await cli(["project", "add", path.join(base, "nope"), "--home", home], env)).code).toBe(1);
      expect((await cli(["project", "add", "--home", home], env)).code).toBe(2);
      expect((await cli(["project", "--home", home], env)).code).toBe(2);
    });

    it("lists, adopts, installs and uninstalls a skill, explaining each refusal", async () => {
      const { home, claude, env } = await setup();
      const args = (...a: string[]) => [...a, "--home", home];

      const before = await cli(args("skills", "list"), env);
      expect(before.out).toContain(path.join(claude, "skills"));
      expect(before.out).toMatch(/lavish\s+unmanaged\s+-\s+Does a thing/);

      expect((await cli(args("skills", "adopt", "lavish"), env)).out).toBe("Adopted lavish into the factory");
      expect((await cli(args("skills", "list"), env)).out).toMatch(/lavish\s+factory\s+in-sync/);

      await writeFile(path.join(claude, "skills", "lavish", "extra.md"), "added outside");
      expect((await cli(args("skills", "list"), env)).out).toMatch(/lavish\s+factory\s+drift/);

      const refused = await cli(args("skills", "install", "lavish"), env);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("Re-run with --overwrite");
      expect((await stat(path.join(claude, "skills", "lavish", "extra.md"))).isFile()).toBe(true);

      const installed = await cli(args("skills", "install", "lavish", "--overwrite"), env);
      expect(installed.out).toContain(`Installed lavish into ${path.join(claude, "skills", "lavish")}`);
      await expect(stat(path.join(claude, "skills", "lavish", "extra.md"))).rejects.toThrow();
      expect((await cli(args("skills", "install", "lavish"), env)).out).toContain("already up to date");

      await writeFile(path.join(claude, "skills", "lavish", "extra.md"), "edited again");
      const kept = await cli(args("skills", "uninstall", "lavish"), env);
      expect(kept.code).toBe(1);
      expect(kept.err).toContain("Re-run with --force");
      expect((await cli(args("skills", "uninstall", "lavish", "--force"), env)).out).toBe("Removed lavish from its skill folder");
      expect((await cli(args("skills", "list"), env)).out).toMatch(/lavish\s+factory\s+missing/);

      expect((await cli(args("skills", "install"), env)).code).toBe(2);
      expect((await cli(args("skills"), env)).code).toBe(2);
      expect((await cli(args("skills", "adopt", "absent"), env)).code).toBe(1);
    });

    it("shows a project's own skill folder with --project", async () => {
      const { home, env } = await setup();
      const repo = path.join(base, "code", "acme-web");
      await mkdir(path.join(repo, ".claude", "skills", "release-notes"), { recursive: true });
      await writeFile(path.join(repo, ".claude", "skills", "release-notes", "SKILL.md"), md("release-notes"));
      await sh("git", ["-C", repo, "init", "-q", "-b", "main"]);
      await sh("git", ["-C", repo, "remote", "add", "origin", "git@github.com:acme/web.git"]);
      await cli(["project", "add", repo, "--home", home], env);

      const out = (await cli(["skills", "list", "--project", "acme-web", "--home", home], env)).out;
      expect(out).toMatch(/release-notes\s+unmanaged/);
      expect(out).not.toContain("lavish");
      expect((await cli(["skills", "adopt", "release-notes", "--project", "acme-web", "--home", home], env)).code).toBe(0);
    });
  });

  describe("missions and items", () => {
    async function setup() {
      const home = path.join(base, "home");
      await cli(["init", "--home", home]);
      return home;
    }

    it("reports what is missing for missions, with the fix, and a failing exit code", async () => {
      const home = await setup();
      const res = await cli(["missions", "status", "--home", home], { PATH: "" });
      expect(res.code).toBe(1);
      expect(res.out).toMatch(/FAIL\s+firstmate\s+firstmate is not at .*factory missions setup/);
      expect(res.out).toMatch(/FAIL\s+tmux\s+tmux not found. Install it/);
      expect(res.out).toContain("real workers enabled: no");
    });

    it("sets firstmate up only when asked, and says so when it is already there", async () => {
      const home = await setup();
      const clone = path.join(base, "firstmate-clone");
      await mkdir(clone, { recursive: true });
      await sh("git", ["-C", clone, "init", "-q", "-b", "main"]);
      await sh("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x"]);
      const res = await cli(["missions", "setup", "--home", home], { FACTORY_FIRSTMATE_DIR: clone });
      expect(res.code).toBe(0);
      expect(res.out).toMatch(/already installed at commit [0-9a-f]+/);
      expect(res.out).toContain("Warning: this is not the commit the adapter was verified against (2f000eb4)");
    });

    it("needs --yes, and a warning, before real workers are enabled", async () => {
      const home = await setup();
      const refused = await cli(["missions", "enable-real-workers", "--home", home]);
      expect(refused.code).toBe(2);
      expect(refused.out).toContain("~/.claude.json");
      expect(refused.err).toContain("Nothing was changed");
      expect((await cli(["missions", "status", "--home", home], { PATH: "" })).out).toContain("real workers enabled: no");

      const allowed = await cli(["missions", "enable-real-workers", "--yes", "--home", home]);
      expect(allowed.code).toBe(0);
      expect((await cli(["missions", "status", "--home", home], { PATH: "" })).out).toContain("real workers enabled: yes");
      expect((await cli(["missions", "--home", home])).code).toBe(2);
    });

    it("lists items with the stage they are at", async () => {
      const home = await setup();
      expect((await cli(["items", "list", "--home", home])).out).toContain("No items yet");
      const opened = await FactoryHome.open(home);
      await saveProject(opened, { name: "acme-web", remote: "git@github.com:acme/web.git" });
      const item = await createItem(opened, { project: "acme-web", title: "Add OAuth login", idea: "Sign in with Google." });

      const res = await cli(["items", "list", "--home", home]);
      expect(res.out).toMatch(new RegExp(`${item.id}\\s+acme-web\\s+plan: pending\\s+Add OAuth login`));
      expect((await cli(["items", "list", "--project", "other", "--home", home])).out).toContain("No items yet");
      expect((await cli(["items", "show", "--home", home])).code).toBe(2);
    });
  });

  describe("gate daemon", () => {
    // A stand-in no-mistakes that only knows the daemon commands: it is "up" while $NM_HOME/up exists.
    const SCRIPT = `#!/bin/bash
F="$NM_HOME/up"
mkdir -p "$NM_HOME"
case "$1 $2" in
  "daemon status") if [ -e "$F" ]; then echo "daemon running (pid 1)"; exit 0; else echo "daemon not running"; exit 1; fi ;;
  "daemon run") touch "$F"; n=0; while [ -e "$F" ] && [ $n -lt 150 ]; do sleep 0.2; n=$((n+1)); done; exit 0 ;;
  "daemon stop") if [ -e "$NM_HOME/busy" ] && [ "$3" != "--force" ]; then echo "runs are active" >&2; exit 1; fi; rm -f "$F"; echo "daemon stopped"; exit 0 ;;
esac
exit 2
`;

    async function setup() {
      const home = path.join(base, "home");
      await cli(["init", "--home", home]);
      const bin = path.join(base, "bin");
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, "no-mistakes"), SCRIPT);
      await chmod(path.join(bin, "no-mistakes"), 0o755);
      return { home, env: { PATH: `${bin}:/usr/bin:/bin` }, nmHome: path.join(home, ".local", "nm-home") };
    }

    it("starts, checks and stops the daemon the factory owns", async () => {
      const { home, env } = await setup();
      const args = (...a: string[]) => [...a, "--home", home];

      expect((await cli(args("gate", "daemon", "status"), env)).code).toBe(1);
      const started = await cli(args("gate", "daemon", "start"), env);
      try {
        expect(started.code).toBe(0);
        expect(started.out).toContain(path.join(home, ".local", "logs", "no-mistakes-daemon.log"));
        const status = await cli(args("gate", "daemon", "status"), env);
        expect(status).toMatchObject({ code: 0, out: "The no-mistakes daemon is running" });
      } finally {
        await cli(args("gate", "daemon", "stop"), env);
      }
      const after = await cli(args("gate", "daemon", "status"), env);
      expect(after).toMatchObject({ code: 1, out: "The no-mistakes daemon is not running" });
    });

    it("says how to stop a daemon that refuses because runs are active", async () => {
      const { home, env, nmHome } = await setup();
      const args = (...a: string[]) => [...a, "--home", home];
      await cli(args("gate", "daemon", "start"), env);
      await writeFile(path.join(nmHome, "busy"), "");

      const refused = await cli(args("gate", "daemon", "stop"), env);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("runs are active");
      expect(refused.err).toContain("--force");
      expect((await cli(args("gate", "daemon", "stop", "--force"), env)).code).toBe(0);
    });

    it("reports a missing tool, and a bad command with the right usage", async () => {
      const { home } = await setup();
      const missing = await cli(["gate", "daemon", "start", "--home", home], { PATH: "/usr/bin:/bin" });
      expect(missing.code).toBe(1);
      expect(missing.err).toContain("not installed");
      for (const bad of [["gate"], ["gate", "daemon"], ["gate", "daemon", "restart"], ["gate", "runs"]]) {
        expect((await cli([...bad, "--home", home])).code, bad.join(" ")).toBe(2);
      }
    });
  });

  it("commands on a missing home say how to create one", async () => {
    const r = await cli(["reindex", "--home", path.join(base, "missing")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("factory init");
  });
});
