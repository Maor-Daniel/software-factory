import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FactoryHome, addReference, createItem, saveProject, updateSettings } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startServer } from "@factory/server";
import { VERSION, findWebRoot, openBrowser, run } from "../src/cli";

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

  describe("tools and export --dry-run", () => {
    async function withStandIns() {
      const bin = path.join(base, "bin");
      await mkdir(bin);
      for (const [name, line] of [["git", "git version 2.54.0"], ["no-mistakes", "no-mistakes version v1.111.0 (unknown) unknown"]] as const) {
        await writeFile(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' '${line}'\n`);
        await chmod(path.join(bin, name), 0o755);
      }
      const home = path.join(base, "home");
      await cli(["init", "--home", home]);
      return { home, env: { PATH: bin } };
    }

    it("shows the versions, pins them, and says when one moved", async () => {
      const { home, env } = await withStandIns();
      const first = await cli(["tools", "--home", home], env);
      expect(first.code).toBe(0);
      expect(first.out).toMatch(/no-mistakes\s+1\.111\.0\s+pinned -\s+not pinned/);
      expect(first.out).toMatch(/gh\s+-\s+pinned -\s+not installed/);
      expect(first.out).not.toContain("Something moved");

      const pinned = await cli(["tools", "pin", "--home", home], env);
      expect(pinned.code).toBe(0);
      expect(pinned.out).toMatch(/no-mistakes\s+1\.111\.0\s+pinned 1\.111\.0\s+ok/);
      expect(JSON.parse(await readFile(path.join(home, "factory.json"), "utf8")).tools).toMatchObject({ git: "2.54.0", "no-mistakes": "1.111.0" });

      await writeFile(path.join(env.PATH, "no-mistakes"), "#!/bin/sh\nprintf '%s\\n' 'no-mistakes version v1.112.0 (unknown) unknown'\n");
      const moved = await cli(["tools", "--home", home], env);
      expect(moved.out).toMatch(/no-mistakes\s+1\.112\.0\s+pinned 1\.111\.0\s+CHANGED/);
      expect(moved.out).toContain("Something moved since the versions were pinned");
    });

    it("rejects anything but `tools` and `tools pin`", async () => {
      const { home, env } = await withStandIns();
      const res = await cli(["tools", "unpin", "--home", home], env);
      expect(res.code).toBe(2);
      expect(res.err).toContain("use `tools` or `tools pin`");
    });

    it("shows what an export would hold without writing one, and exits 1 when the secret scan would stop it", async () => {
      const { home } = await withStandIns();
      const before = await readdir(process.cwd());
      const ok = await cli(["export", "--dry-run", "--home", home]);
      expect(ok.code).toBe(0);
      expect(ok.out).toMatch(/config\s+2 files/);
      expect(ok.out).toContain("Left out on purpose: .cache, .secret, .local");
      expect(ok.out).toContain("The secret scan found nothing");
      expect(await readdir(process.cwd())).toEqual(before);

      const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;
      await writeFile(path.join(home, "config", "notes.txt"), `deploy with ${secret}\n`);
      const blocked = await cli(["export", "--dry-run", "--home", home]);
      expect(blocked.code).toBe(1);
      expect(blocked.out).toContain("Secret scan: config/notes.txt:1 (github-token)");
      expect(blocked.out).not.toContain(secret);
    });
  });

  it("prints its version for --version and -v, without needing a home", async () => {
    for (const flag of ["--version", "-v"]) {
      const res = await cli([flag]);
      expect(res).toMatchObject({ code: 0, out: `factory ${VERSION}`, err: "" });
    }
    // From the sources it says so, instead of making up a number.
    expect(VERSION).toBe("dev");
  });

  describe("findWebRoot", () => {
    const have = (...files: string[]) => (f: string) => files.includes(f);
    it("prefers the UI packaged next to the program, then the one built in a checkout, and says none when there is neither", () => {
      expect(findWebRoot("/pkg/dist", have("/pkg/dist/web/index.html", "/web/dist/index.html"))).toBe("/pkg/dist/web");
      expect(findWebRoot("/repo/packages/cli/src", have("/repo/packages/web/dist/index.html"))).toBe("/repo/packages/web/dist");
      expect(findWebRoot("/repo/packages/cli/src", have())).toBeUndefined();
    });
    it("needs an index.html in the folder, not just the folder", () => {
      expect(findWebRoot("/pkg/dist", have("/pkg/dist/web/other.html"))).toBeUndefined();
    });
  });

  describe("open", () => {
    async function running() {
      const home = await FactoryHome.init(path.join(base, "home"));
      const server = await startServer({ home, port: 0, supervise: false, globalSkillsDir: path.join(base, "skills") });
      return { home, server };
    }
    const withBrowser = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
      const opened: string[] = [];
      const out: string[] = [];
      const err: string[] = [];
      const code = await run(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, env, { openBrowser: async (url) => void opened.push(url) });
      return { code, opened, out: out.join("\n"), err: err.join("\n") };
    };

    it("opens the running factory signed in, with the token of this home in the address", async () => {
      const { home, server } = await running();
      try {
        const res = await withBrowser(["open", "--home", home.root, "--port", String(server.port)]);
        expect(res).toMatchObject({ code: 0, opened: [`http://127.0.0.1:${server.port}/#token=${server.token}`], out: `Opened the factory on port ${server.port} in your browser.`, err: "" });
        expect(res.out).not.toContain(server.token); // what it says never shows the token
      } finally {
        await server.close();
      }
    });

    it("takes the port from the settings when none is given", async () => {
      const { home, server } = await running();
      try {
        await updateSettings(home, { port: server.port });
        expect((await withBrowser(["open", "--home", home.root])).opened).toEqual([`http://127.0.0.1:${server.port}/#token=${server.token}`]);
      } finally {
        await server.close();
      }
    });

    it("prints the address instead of opening it with --print", async () => {
      const { home, server } = await running();
      try {
        const res = await withBrowser(["open", "--print", "--home", home.root, "--port", String(server.port)]);
        expect(res).toMatchObject({ code: 0, opened: [], out: `http://127.0.0.1:${server.port}/#token=${server.token}` });
      } finally {
        await server.close();
      }
    });

    it("says the factory is not running, and opens nothing, when nothing answers", async () => {
      const { home, server } = await running();
      const port = server.port;
      await server.close();
      const res = await withBrowser(["open", "--home", home.root, "--port", String(port)]);
      expect(res.code).toBe(1);
      expect(res.opened).toEqual([]);
      expect(res.err).toContain(`not running on port ${port}`);
      expect(res.err).toContain("factory serve");
    });

    it("opens nothing when the port is answered by another factory, whose token is not this home's", async () => {
      const mine = await FactoryHome.init(path.join(base, "mine"));
      const otherHome = await FactoryHome.init(path.join(base, "other"));
      const other = await startServer({ home: otherHome, port: 0, supervise: false, globalSkillsDir: path.join(base, "skills") });
      try {
        const res = await withBrowser(["open", "--home", mine.root, "--port", String(other.port)]);
        expect(res.code).toBe(1);
        expect(res.opened).toEqual([]);
        expect(res.err).toContain("does not accept this home's token");
        expect(res.err).not.toContain(other.token);
      } finally {
        await other.close();
      }
    });

    it("says what to do when the browser cannot be started", async () => {
      const { home, server } = await running();
      try {
        const err: string[] = [];
        const code = await run(["open", "--home", home.root, "--port", String(server.port)], { out: () => undefined, err: (l) => err.push(l) }, {}, { openBrowser: async () => Promise.reject(new Error("Could not start open: ENOENT")) });
        expect(code).toBe(1);
        expect(err.join("\n")).toContain("Could not start open");
        expect(err.join("\n")).toContain("factory open --print");
      } finally {
        await server.close();
      }
    });

    it("rejects a port that is not one, and a home that is not there", async () => {
      const home = await FactoryHome.init(path.join(base, "home"));
      for (const port of ["0", "70000", "abc", "-1"]) expect((await withBrowser(["open", "--home", home.root, "--port", port])).code, port).toBe(2);
      expect((await withBrowser(["open", "--home", path.join(base, "nowhere")])).err).toContain("factory init");
    });

    describe("openBrowser", () => {
      async function standIn(name: string) {
        const bin = path.join(base, `bin-${name}`);
        const log = path.join(base, `${name}.args`);
        await mkdir(bin, { recursive: true });
        await writeFile(path.join(bin, name), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${log}"\n`);
        await chmod(path.join(bin, name), 0o755);
        return { bin, log };
      }
      const withPath = async (bin: string, work: () => Promise<void>) => {
        const before = process.env.PATH;
        process.env.PATH = bin;
        try {
          await work();
        } finally {
          process.env.PATH = before;
        }
      };
      const url = "http://127.0.0.1:4400/#token=a-b_c&x=1 2";

      it("hands the address to the system's opener as one argument, with no shell to split it", async () => {
        for (const [platform, name, expected] of [
          ["darwin", "open", [url]],
          ["linux", "xdg-open", [url]],
          ["win32", "cmd", ["/c", "start", "", url]],
        ] as const) {
          const { bin, log } = await standIn(name);
          await withPath(bin, () => openBrowser(url, platform));
          expect((await readFile(log, "utf8")).replace(/\n$/, "").split("\n"), platform).toEqual(expected);
        }
      });

      it("fails with a message that names the opener when it is not there", async () => {
        await withPath(path.join(base, "empty"), async () => {
          await expect(openBrowser(url, "linux")).rejects.toThrow(/Could not start xdg-open/);
        });
      });
    });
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

    it("starts a project from nothing, and says what a missing option is", async () => {
      const { home } = await setup();
      const parent = path.join(base, "code");
      const remotes = path.join(base, "remotes");
      const bin = path.join(base, "bin");
      await mkdir(parent);
      await mkdir(bin);
      await sh("git", ["init", "-q", "--bare", "-b", "main", path.join(remotes, "octocat", "photos.git")]);
      // A stand-in gh that signs in as octocat and "creates" the repository by adding it as origin.
      await writeFile(
        path.join(bin, "gh"),
        '#!/bin/bash\ncase "$1 $2" in\n"--version "*) echo gh;;\n"api user") echo octocat;;\n"api user/orgs") ;;\n"repo create") while [ $# -gt 0 ]; do [ "$1" = "--source" ] && src="$2"; shift; done; git -C "$src" remote add origin "https://github.com/octocat/photos.git";;\n*) exit 2;;\nesac\n',
      );
      await chmod(path.join(bin, "gh"), 0o755);
      const gitconfig = path.join(base, "gitconfig");
      await writeFile(gitconfig, `[user]\n\tname = T\n\temail = t@example.invalid\n[url "file://${remotes}/"]\n\tinsteadOf = https://github.com/\n`);
      const env = { PATH: `${bin}:/usr/bin:/bin`, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1", HOME: base };

      expect((await cli(["project", "new", "--home", home], env)).code).toBe(2);
      expect((await cli(["project", "new", "photos", "--owner", "octocat", "--home", home], env)).code).toBe(2);

      const started = await cli(["project", "new", "photos", "--parent", parent, "--owner", "octocat", "--idea", "Sort my photos.", "--home", home], env);
      expect(started.err).toBe("");
      expect(started.code).toBe(0);
      expect(started.out).toContain("Started photos");
      expect(started.out).toContain("Done: folder, git, repository, push, project");
      expect(await readFile(path.join(parent, "photos", "README.md"), "utf8")).toBe("# photos\n\nSort my photos.\n");
      expect((await cli(["project", "list", "--home", home], env)).out).toContain("photos");

      const again = await cli(["project", "new", "photos", "--parent", parent, "--owner", "octocat", "--home", home], env);
      expect(again.code).toBe(0);
      expect(again.out).toContain("Already there: folder, git, repository, push");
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

    describe("the first mate", () => {
      /** A machine where a first mate can run: Claude Code signed in and set up, and a firstmate with the scripts a first mate needs. */
      async function ready() {
        const home = await setup();
        const machine = await mkdtemp(path.join(tmpdir(), "sf-cli-first-mate-"));
        const bin = path.join(machine, "bin");
        const fm = path.join(machine, "firstmate");
        await mkdir(bin, { recursive: true });
        await mkdir(path.join(fm, "bin"), { recursive: true });
        await writeFile(path.join(bin, "claude"), `#!/bin/sh\necho '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'\n`);
        await chmod(path.join(bin, "claude"), 0o755);
        for (const name of ["fm-spawn.sh", "fm-inbox.sh", "fm-session-start.sh"]) {
          await writeFile(path.join(fm, "bin", name), "#!/bin/sh\n");
          await chmod(path.join(fm, "bin", name), 0o755);
        }
        await writeFile(path.join(machine, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
        const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: machine, FACTORY_FIRSTMATE_DIR: fm };
        return { home, machine, env };
      }

      it("needs --yes and a warning before it is turned on, and changes nothing without it", async () => {
        const { home, env } = await ready();
        const refused = await cli(["missions", "first-mate", "on", "--home", home], env);
        expect(refused.code).toBe(2);
        expect(refused.out).toContain("shell access");
        expect(refused.out).toContain("an AI");
        expect(refused.out).toContain("~/.claude.json");
        expect(refused.err).toContain("Nothing was changed. Re-run with --yes to turn it on.");
        expect((await cli(["missions", "status", "--home", home], env)).out).toContain("supervised by: the factory");
      });

      it("turns it on and off, and the status says which", async () => {
        const { home, env } = await ready();
        const on = await cli(["missions", "first-mate", "on", "--yes", "--home", home], env);
        expect(on.code, on.err).toBe(0);
        expect(on.out).toContain("The first mate is turned on");
        expect((await cli(["missions", "status", "--home", home], env)).out).toContain("supervised by: a first mate");
        const off = await cli(["missions", "first-mate", "off", "--home", home], env);
        expect(off.code).toBe(0);
        expect((await cli(["missions", "status", "--home", home], env)).out).toContain("supervised by: the factory");
      });

      it("refuses to turn it on when Claude Code or firstmate's scripts are missing, naming what is wrong, and changes nothing", async () => {
        const { home, env, machine } = await ready();
        const noClaude = await cli(["missions", "first-mate", "on", "--yes", "--home", home], { ...env, PATH: "/usr/bin:/bin" });
        expect(noClaude.code).toBe(1);
        expect(noClaude.err).toContain("first-mate-claude");
        expect(noClaude.err).toContain("Nothing was changed");
        await rm(path.join(machine, "firstmate", "bin", "fm-inbox.sh"));
        const noScript = await cli(["missions", "first-mate", "on", "--yes", "--home", home], env);
        expect(noScript.code).toBe(1);
        expect(noScript.err).toContain("fm-inbox.sh");
        expect((await cli(["missions", "status", "--home", home], env)).out).toContain("supervised by: the factory");
      });

      it("says what it can do when the action is not one of those", async () => {
        const { home, env } = await ready();
        for (const args of [["missions", "first-mate"], ["missions", "first-mate", "maybe"]]) {
          const res = await cli([...args, "--home", home], env);
          expect(res.code, args.join(" ")).toBe(2);
          expect(res.err).toContain("missions first-mate on --yes");
        }
      });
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

  describe("references", () => {
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels")]);

    async function setup() {
      const home = path.join(base, "home");
      await cli(["init", "--home", home]);
      // A stand-in browser that writes a PNG where it is told to.
      const bin = path.join(base, "bin");
      await mkdir(bin, { recursive: true });
      const chrome = path.join(bin, "fake-chrome");
      await writeFile(chrome, '#!/bin/bash\nfor a in "$@"; do case "$a" in --screenshot=*) printf \'\\211PNG\\r\\n\\032\\nshot\' > "${a#--screenshot=}";; esac; done\n');
      await chmod(chrome, 0o755);
      return { home, env: { FACTORY_CHROME: chrome, PATH: "/usr/bin:/bin" }, args: (...a: string[]) => [...a, "--home", home] };
    }

    it("keeps a web page with a screenshot, an image, and lists them with their tags", async () => {
      const { env, args } = await setup();
      const png = path.join(base, "Hero Shot.png");
      await writeFile(png, PNG);

      const page = await cli(args("refs", "add", "https://93.184.216.34/pricing", "--title", "Pricing page", "--tag", "Landing, Pricing", "--note", "Clear tiers"), env);
      expect(page.code).toBe(0);
      expect(page.out).toMatch(/^Kept r-[0-9a-f]{8}: Pricing page\nTook a screenshot$/);
      const image = await cli(args("refs", "add", png, "--tag", "design"), env);
      expect(image.out).toMatch(/^Kept r-[0-9a-f]{8}: Hero Shot \(image\)$/);

      const all = await cli(args("refs", "list"), env);
      expect(all.out).toMatch(/r-[0-9a-f]{8}  site\s+ Pricing page  \[landing, pricing\]  https:\/\/93\.184\.216\.34\/pricing  \(screenshot\)/);
      expect(all.out).toMatch(/image\s+ Hero Shot  \[design\]  r-[0-9a-f]{8}\/Hero-Shot\.png/);
      expect((await cli(args("refs", "list", "--tag", "design"), env)).out).not.toContain("Pricing page");
      expect((await cli(args("refs", "list", "--tag", "nothing"), env)).out).toContain("No references yet");
    });

    it("keeps the reference even when no screenshot can be taken, and says why", async () => {
      const { env, args } = await setup();
      const noBrowser = await cli(args("refs", "add", "https://93.184.216.34/"), { PATH: "/usr/bin:/bin", FACTORY_CHROME: "/nowhere" });
      expect(noBrowser.code).toBe(0);
      expect(noBrowser.out).toMatch(/Kept r-[0-9a-f]{8}: 93\.184\.216\.34\nNo screenshot: FACTORY_CHROME does not point at a browser/);
      const local = await cli(args("refs", "add", "http://localhost:3000/", "--title", "My dev server"), env);
      expect(local.out).toContain("No screenshot: A screenshot is only taken of pages on the public internet");
      const skipped = await cli(args("refs", "add", "https://93.184.216.34/x", "--no-thumb"), env);
      expect(skipped.out).not.toContain("screenshot");
      expect((await cli(args("refs", "list"), env)).out.match(/r-[0-9a-f]{8}/g)).toHaveLength(3);
    });

    it("refuses what it cannot keep", async () => {
      const { env, args } = await setup();
      const svg = path.join(base, "logo.svg");
      await writeFile(svg, "<svg/>");
      expect((await cli(args("refs", "add", svg), env)).code).toBe(1);
      expect((await cli(args("refs", "add", path.join(base, "missing.png")), env)).err).toContain("neither a web address nor a file");
      expect((await cli(args("refs", "add", "javascript:alert(1)"), env)).code).toBe(1);
      expect((await cli(args("refs", "add", "https://93.184.216.34/", "--kind", "weird", "--no-thumb"), env)).code).toBe(1);
      expect((await cli(args("refs", "list"), env)).out).toContain("No references yet");
    });

    it("deletes a reference, but asks first when an item uses it", async () => {
      const { home, env, args } = await setup();
      const added = await cli(args("refs", "add", "https://93.184.216.34/", "--no-thumb"), env);
      const id = /r-[0-9a-f]{8}/.exec(added.out)?.[0] as string;
      const opened = await FactoryHome.open(home);
      await saveProject(opened, { name: "acme-web", remote: "git@github.com:acme/web.git" });
      await createItem(opened, { project: "acme-web", title: "Add login", idea: "Sign in.", references: [id] });

      const refused = await cli(args("refs", "rm", id), env);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("one item uses this reference: Add login");
      expect((await cli(args("refs", "rm", id, "--force"), env)).out).toBe(`Deleted ${id}`);
      expect((await cli(args("refs", "rm", id), env)).code).toBe(1); // already gone
    });

    it("reports a bad command with the right usage", async () => {
      const { env, args } = await setup();
      for (const bad of [["refs"], ["refs", "add"], ["refs", "rm"], ["refs", "wipe"]]) expect((await cli(args(...bad), env)).code, bad.join(" ")).toBe(2);
    });
  });

  describe("activity", () => {
    const RUNS_FILE = fileURLToPath(new URL("../../../fixtures/gh-run-list.with-titles.json", import.meta.url));

    // A stand-in gh that only knows `run list`, and records how often it was asked.
    async function setup(mode: "ok" | "signed-out" = "ok") {
      const home = path.join(base, "home");
      await cli(["init", "--home", home]);
      const opened = await FactoryHome.open(home);
      await saveProject(opened, { name: "acme-web", remote: "git@github.com:acme/web.git" });
      await saveProject(opened, { name: "local-only", remote: "/srv/git/local.git" });
      const bin = path.join(base, "bin");
      await mkdir(bin, { recursive: true });
      const log = path.join(base, "gh.log");
      await writeFile(
        path.join(bin, "gh"),
        `#!/bin/bash
echo "$@" >> "${log}"
if [ "$1 $2" = "run list" ]; then
  ${mode === "ok" ? `cat "${RUNS_FILE}"` : 'echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 1'}
  exit $?
fi
exit 0
`,
      );
      await chmod(path.join(bin, "gh"), 0o755);
      return { home, env: { PATH: `${bin}:/usr/bin:/bin` }, log, args: (...a: string[]) => [...a, "--home", home] };
    }

    it("shows the runs next to the factory's events, after asking GitHub once", async () => {
      const { home, env, log, args } = await setup();
      const it = await createItem(await FactoryHome.open(home), { project: "acme-web", title: "Add login", idea: "Sign in." });
      expect(it.id).toMatch(/^w-/);

      const res = await cli(args("activity", "--project", "acme-web"), env);
      expect(res.code).toBe(0);
      expect(res.out).toMatch(/acme-web\s+acme\/web\s+ok \(read /);
      expect(res.out).toMatch(/ci\s+acme-web\s+CI passed\s+feature\/multiply · pull_request · feat: add multiply function to calc/);
      expect(res.out).toMatch(/factory\s+acme-web\s+Item created\s+Add login/);
      expect((await readFile(log, "utf8")).trim().split("\n")).toHaveLength(1);
      expect((await readFile(log, "utf8"))).toContain("run list --repo acme/web --limit 50 --json databaseId,workflowName,displayTitle");
    });

    it("filters by source, and does not ask GitHub when only the factory's events are wanted", async () => {
      const { env, log, args } = await setup();
      const res = await cli(args("activity", "--source", "factory"), env);
      expect(res.code).toBe(0);
      expect(res.out).not.toMatch(/\bci\s/);
      await expect(stat(log)).rejects.toThrow();
    });

    it("says why GitHub could not be read, and still shows what it has", async () => {
      const { env, args } = await setup("signed-out");
      const res = await cli(args("activity", "--project", "acme-web"), env);
      expect(res.code).toBe(0);
      expect(res.out).toMatch(/acme-web\s+acme\/web\s+signed-out - gh is not signed in\. Run `gh auth login`/);
      expect(res.out).toContain("Nothing yet.");
    });

    it("says a project that is not on github.com has no runs", async () => {
      const { env, log, args } = await setup();
      const res = await cli(args("activity", "--project", "local-only"), env);
      expect(res.out).toMatch(/local-only\s+not on github\.com\s+no-github/);
      await expect(stat(log)).rejects.toThrow();
    });

    it("refreshes on request, and reports a bad command with the right usage", async () => {
      const { env, log, args } = await setup();
      const res = await cli(args("activity", "refresh"), env);
      expect(res.out).toContain("Asked GitHub for the latest runs");
      expect((await readFile(log, "utf8")).trim().split("\n")).toHaveLength(1);
      for (const bad of [["activity", "wipe"], ["activity", "--source", "everything"], ["activity", "--limit", "0"], ["activity", "--limit", "abc"], ["activity", "--limit", "9999"]]) {
        expect((await cli(args(...bad), env)).code, bad.join(" ")).toBe(2);
      }
      expect((await cli(args("activity", "--project", "nope"), env)).code).toBe(1);
    });
  });

  describe("claude account", () => {
    const AGENT = "---\nname: reviewer\ndescription: Reviews diffs\n---\nBe strict.\n";
    // A stand-in claude that only knows `auth status --json`, and records which environment it was started with.
    const SCRIPT = (status: string) => `#!/bin/bash
if [ "$1 $2" = "auth status" ]; then
  echo "key=[$ANTHROPIC_API_KEY]" >> "$CLAUDE_CONFIG_DIR/.seen-env"
  echo '${status}'
  exit 0
fi
exit 2
`;
    const SIGNED_IN = '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max","email":"someone@example.invalid"}';

    async function setup(status = SIGNED_IN) {
      const home = path.join(base, "home");
      await cli(["init", "--home", home]);
      const configDir = path.join(base, "claude-config");
      await mkdir(path.join(configDir, "agents"), { recursive: true });
      const bin = path.join(base, "bin");
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, "claude"), SCRIPT(status));
      await chmod(path.join(bin, "claude"), 0o755);
      const env = { PATH: `${bin}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: configDir };
      return { home, configDir, env, args: (...a: string[]) => [...a, "--home", home] };
    }

    it("shows the login, what the account holds and what is carried", async () => {
      const { configDir, env, args } = await setup();
      await writeFile(path.join(configDir, "CLAUDE.md"), "# rules\n");
      await writeFile(path.join(configDir, "agents", "reviewer.md"), AGENT);
      await writeFile(path.join(configDir, "settings.json"), '{"model":"hidden-model","apiKeyHelper":"echo hidden-helper"}');

      let res = await cli(args("claude", "status"), env);
      expect(res.code).toBe(0);
      expect(res.out).toContain("Signed in to the claude.ai subscription (max)");
      expect(res.out).toContain(`Claude folder: ${configDir}`);
      expect(res.out).toMatch(/claude-md\s+unmanaged/);
      expect(res.out).toMatch(/agent:reviewer\s+unmanaged/);
      expect(res.out).toContain("settings.json: 2 settings (values are never shown)");
      expect(res.out).toContain("warning: apiKeyHelper is set");
      for (const hidden of ["hidden-model", "hidden-helper", "example.invalid"]) expect(res.out, hidden).not.toContain(hidden);

      await cli(args("claude", "adopt", "claude-md"), env);
      res = await cli(args("claude", "status"), env);
      expect(res.out).toMatch(/claude-md\s+in-sync/);
    });

    it("adopts, pulls, installs and uninstalls, and keeps a copy of anything it replaces", async () => {
      const { configDir, env, args } = await setup();
      const file = path.join(configDir, "agents", "reviewer.md");
      await writeFile(file, AGENT);

      expect((await cli(args("claude", "adopt", "agent:reviewer"), env)).out).toBe("Adopted agent:reviewer into the factory");
      await writeFile(file, `${AGENT}Edited.\n`);
      expect((await cli(args("claude", "pull", "agent:reviewer"), env)).out).toBe("Pulled agent:reviewer from the account into the factory");
      expect((await cli(args("claude", "uninstall", "agent:reviewer"), env)).out).toBe("Removed agent:reviewer from the account");
      expect((await cli(args("claude", "install", "agent:reviewer"), env)).out).toBe("Installed agent:reviewer into the account");

      await writeFile(file, "my own edit\n");
      const refused = await cli(args("claude", "install", "agent:reviewer"), env);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("edited outside the factory");
      expect(await readFile(file, "utf8")).toBe("my own edit\n");
      const forced = await cli(args("claude", "install", "agent:reviewer", "--overwrite"), env);
      expect(forced.out).toContain("The replaced file was kept at");
      expect(await readFile(file, "utf8")).toBe(`${AGENT}Edited.\n`);
    });

    it("fails when Claude Code is not signed in, and says what to run", async () => {
      const { env, args } = await setup('{"loggedIn":false}');
      const res = await cli(args("claude", "status"), env);
      expect(res.code).toBe(1);
      expect(res.out).toContain("claude auth login");
    });

    it("asks Claude Code without the API key, and says it removed it", async () => {
      const { configDir, env, args } = await setup();
      const res = await cli(args("claude", "status"), { ...env, ANTHROPIC_API_KEY: "sk-ant-api03-shouldnotshow" });
      expect(res.out).toContain("ANTHROPIC_API_KEY is set here. Workers and the gate are started without it");
      expect(res.out).not.toContain("shouldnotshow");
      expect(await readFile(path.join(configDir, ".seen-env"), "utf8")).toBe("key=[]\n");
    });

    it("records plugins and reports a bad command with the right usage", async () => {
      const { env, args } = await setup();
      expect((await cli(args("claude", "plugins", "record"), env)).out).toBe("Recorded 0 plugins by name and version");
      for (const bad of [["claude"], ["claude", "adopt"], ["claude", "plugins"], ["claude", "wipe", "x"]]) {
        expect((await cli(args(...bad), env)).code, bad.join(" ")).toBe(2);
      }
    });
  });

  it("commands on a missing home say how to create one", async () => {
    const r = await cli(["reindex", "--home", path.join(base, "missing")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("factory init");
  });
});

describe("factory organize", () => {
  const messy = async () => {
    const folder = path.join(base, "messy");
    await mkdir(folder);
    await writeFile(path.join(folder, "deck.pptx"), "d");
    await writeFile(path.join(folder, "a.pdf"), "a");
    return folder;
  };
  const home = () => path.join(base, "home");

  it("lists what would move and moves nothing without --yes", async () => {
    const folder = await messy();
    const res = await cli(["organize", folder, "--home", home()]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("deck.pptx  ->  Presentations/deck.pptx");
    expect(res.out).toContain("Nothing was moved");
    expect((await readdir(folder)).sort()).toEqual(["a.pdf", "deck.pptx"]);
    expect((await cli(["organize", folder, "--dry-run", "--yes", "--home", home()])).out).not.toContain("Moved ");
    expect((await readdir(folder)).sort()).toEqual(["a.pdf", "deck.pptx"]);
  });

  it("moves with --yes, and undo puts it back", async () => {
    const folder = await messy();
    const res = await cli(["organize", folder, "--yes", "--home", home()]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("Moved 2 of 2 files");
    expect(await readFile(path.join(folder, "Documents", "a.pdf"), "utf8")).toBe("a");
    const undo = await cli(["organize", "undo", folder, "--home", home()]);
    expect(undo).toMatchObject({ code: 0, out: "Put back 2 files" });
    expect((await readdir(folder)).filter((n) => !n.startsWith(".")).sort()).toEqual(["a.pdf", "deck.pptx"]);
  });

  it("says what is wrong when it cannot", async () => {
    expect((await cli(["organize"])).code).toBe(2);
    const missing = await cli(["organize", path.join(base, "nope"), "--home", home()]);
    expect(missing).toMatchObject({ code: 1 });
    expect(missing.err).toContain("Not a folder");
    expect((await cli(["organize", "undo", await messy(), "--home", home()])).err).toContain("nothing here to undo");
  });
});
