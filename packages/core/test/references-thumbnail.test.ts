import http from "node:http";
import net from "node:net";
import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type ExecFn, FactoryHome, type Lookup, captureReferenceThumbnail, captureScreenshot, createFileReference, createUrlReference, findChrome } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)]);
const PUBLIC: Lookup = async () => [{ address: "93.184.216.34" }];

interface Seen {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs: number;
}

/** A stand-in browser: it records how it was started and writes the screenshot where it was told to. */
function browser(write: Buffer | null = PNG, code = 0) {
  const seen: Seen[] = [];
  const exec: ExecFn = async (file, args, opts) => {
    seen.push({ file, args, env: opts.env, cwd: opts.cwd, timeoutMs: opts.timeoutMs });
    const target = args.find((a) => a.startsWith("--screenshot="))?.slice("--screenshot=".length);
    if (write && target) await writeFile(target, write);
    return { code, stdout: "", stderr: "" };
  };
  return { exec, seen };
}

describe("captureScreenshot", () => {
  it("runs the browser headless in a profile of its own, and lets it reach nothing but the guard", async () => {
    const { exec, seen } = browser();
    const png = await captureScreenshot("https://Example.com/pricing", { exec, lookup: PUBLIC, chrome: "/usr/bin/fake-chrome", env: { PATH: "/usr/bin", HOME: "/home/x" } });
    expect(png).toEqual(PNG);

    const run = seen[0] as Seen;
    expect(run.file).toBe("/usr/bin/fake-chrome");
    expect(run.args).toEqual(expect.arrayContaining(["--headless=new", "--disable-extensions", "--disable-background-networking", "--window-size=1280,800"]));
    expect(run.args.at(-1)).toBe("https://example.com/pricing"); // the address comes last, so it is never read as an option
    const profile = run.args.find((a) => a.startsWith("--user-data-dir=")) as string;
    expect(profile).toContain("sf-thumb-");
    expect(profile).not.toContain("/home/x"); // not the user's own profile, with its cookies and logins
    expect(run.timeoutMs).toBe(45_000);

    // Everything goes to the proxy, including what a browser would skip it for, and the browser cannot look a name up by itself.
    expect(run.args.find((a) => a.startsWith("--proxy-server="))).toMatch(/^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/);
    expect(run.args).toContain("--proxy-bypass-list=<-loopback>");
    expect(run.args).toContain("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1");
    expect(run.args).toContain("--disable-quic");
    expect(run.args).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    // The name is no longer pinned to an address for the browser. The guard connects to the address it checked.
    expect(run.args.some((a) => a.startsWith("--host-resolver-rules=MAP example.com"))).toBe(false);
  });

  it("gives the browser only what it needs to start, never the factory's own environment", async () => {
    const { exec, seen } = browser();
    await captureScreenshot("https://example.com/", { exec, lookup: PUBLIC, chrome: "/x/chrome", env: { PATH: "/usr/bin", HOME: "/h", TMPDIR: "/t", LANG: "C", ANTHROPIC_API_KEY: "sk-ant-secret", FACTORY_HOME: "/f", GITHUB_TOKEN: "t" } });
    expect(Object.keys(seen[0]?.env ?? {}).sort()).toEqual(["HOME", "LANG", "PATH", "TMPDIR"]);
  });

  it("throws the profile and the screenshot away afterwards, whatever happened", async () => {
    const ok = browser();
    await captureScreenshot("https://example.com/", { exec: ok.exec, lookup: PUBLIC, chrome: "/x/chrome" });
    const dir = (ok.seen[0]?.args.find((a) => a.startsWith("--screenshot=")) as string).slice("--screenshot=".length);
    await expect(stat(path.dirname(dir))).rejects.toThrow();

    const bad = browser(Buffer.from("not a png"));
    await expect(captureScreenshot("https://example.com/", { exec: bad.exec, lookup: PUBLIC, chrome: "/x/chrome" })).rejects.toThrow();
    const dir2 = (bad.seen[0]?.args.find((a) => a.startsWith("--screenshot=")) as string).slice("--screenshot=".length);
    await expect(stat(path.dirname(dir2))).rejects.toThrow();
  });

  it("starts the guard for the browser, keeps it up while the browser runs and takes it down afterwards, whatever happened", async () => {
    const ports: number[] = [];
    const listening = async (port: number) => new Promise<boolean>((resolve) => {
      const s = net.connect(port, "127.0.0.1");
      s.once("connect", () => (s.destroy(), resolve(true)));
      s.once("error", () => resolve(false));
    });
    const during: boolean[] = [];
    const exec: ExecFn = async (_file, args) => {
      const port = Number(/--proxy-server=http:\/\/127\.0\.0\.1:(\d+)/.exec(args.join(" "))?.[1]);
      ports.push(port);
      during.push(await listening(port));
      throw new Error("the browser fell over");
    };
    await expect(captureScreenshot("https://example.com/", { exec, lookup: PUBLIC, chrome: "/x/chrome" })).rejects.toThrow("fell over");
    expect(during).toEqual([true]);
    expect(await listening(ports[0] as number)).toBe(false);

    const { exec: fine } = browser();
    await captureScreenshot("https://example.com/", { exec: fine, lookup: PUBLIC, chrome: "/x/chrome" });
  });

  /** A stand-in browser that, like a real one, asks the proxy for what the page mentions: its own address and whatever else is on it. */
  function pageThatAsksFor(...extra: ({ connect: string } | { get: string })[]) {
    const answers: number[] = [];
    const exec: ExecFn = async (_file, args) => {
      const port = Number(/--proxy-server=http:\/\/127\.0\.0\.1:(\d+)/.exec(args.join(" "))?.[1]);
      for (const ask of extra) {
        answers.push(
          await new Promise<number>((resolve) => {
            const req = "connect" in ask ? http.request({ host: "127.0.0.1", port, method: "CONNECT", path: ask.connect }) : http.request({ host: "127.0.0.1", port, path: ask.get, headers: { host: new URL(ask.get).host } });
            req.on("connect", (res, socket) => (socket.destroy(), resolve(res.statusCode ?? 0)));
            req.on("response", (res) => (res.resume(), resolve(res.statusCode ?? 0)));
            req.on("error", () => resolve(-1));
            req.end();
          }),
        );
      }
      const target = args.find((a) => a.startsWith("--screenshot=")) as string;
      await writeFile(target.slice("--screenshot=".length), PNG);
      return { code: 0, stdout: "", stderr: "" };
    };
    return { exec, answers };
  }

  it("keeps no screenshot of a page that reached for this machine or the local network, in a redirect, a picture or a frame", async () => {
    for (const ask of [{ connect: "127.0.0.1:8080" }, { connect: "[::ffff:7f00:1]:443" }, { connect: "169.254.169.254:80" }, { get: "http://10.0.0.5/admin" }, { get: "http://localhost:4400/api/health" }, { connect: "printer.local:443" }] as const) {
      const { exec, answers } = pageThatAsksFor(ask);
      const err = await captureScreenshot("https://example.com/", { exec, lookup: PUBLIC, chrome: "/x/chrome" }).catch((e: unknown) => e);
      expect(err, JSON.stringify(ask)).toMatchObject({ code: "reference-invalid", message: expect.stringContaining("no screenshot was kept") });
      expect(answers, JSON.stringify(ask)).toEqual([expect.any(Number)]);
      expect(answers[0]).toBe(403);
    }
  });

  it("names the address the page reached for, in plain characters and not too many of them", async () => {
    const { exec } = pageThatAsksFor({ connect: "10.1.2.3:443" });
    await expect(captureScreenshot("https://example.com/", { exec, lookup: PUBLIC, chrome: "/x/chrome" })).rejects.toMatchObject({ message: expect.stringContaining("something from 10.1.2.3, which is not on the public internet") });

    const long = `${"a".repeat(100)}.localhost`;
    const err = (await captureScreenshot("https://example.com/", { exec: pageThatAsksFor({ connect: `${long}:443` }).exec, lookup: PUBLIC, chrome: "/x/chrome" }).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain(`something from ${"a".repeat(80)}, which`);
    expect(err.message).not.toContain("a".repeat(81));
  });

  it("holds what the page asks for to the lookup and the rule it was given, not to the machine's own", async () => {
    // A name that only this test's lookup knows, answered with an address that only this test's rule calls public.
    const server = net.createServer((s) => s.end());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const own: Lookup = async (host) => (host === "app.test" ? [{ address: "127.0.0.1" }] : [{ address: "93.184.216.34" }]);
      const { exec, answers } = pageThatAsksFor({ connect: `app.test:${port}` });
      await captureScreenshot("https://example.com/", { exec, lookup: own, isPublic: (ip) => ip === "127.0.0.1" || ip === "93.184.216.34", chrome: "/x/chrome" });
      expect(answers).toEqual([200]);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("does not fail a page because it mentions a dead link", async () => {
    const dead: Lookup = async (host) => {
      if (host === "dead.example.org") throw new Error("ENOTFOUND");
      return [{ address: "93.184.216.34" }];
    };
    const { exec, answers } = pageThatAsksFor({ connect: "dead.example.org:443" });
    expect(await captureScreenshot("https://example.com/", { exec, lookup: dead, chrome: "/x/chrome" })).toEqual(PNG);
    expect(answers).toEqual([502]);
  });

  it("says why before it says the page was slow, when a page that reached for something private also ran out of time", async () => {
    const exec: ExecFn = async (_file, args) => {
      const port = Number(/--proxy-server=http:\/\/127\.0\.0\.1:(\d+)/.exec(args.join(" "))?.[1]);
      await new Promise<void>((resolve) => {
        const req = http.request({ host: "127.0.0.1", port, method: "CONNECT", path: "127.0.0.1:80" });
        req.on("response", () => resolve());
        req.on("connect", () => resolve());
        req.on("error", () => resolve());
        req.end();
      });
      return { code: 124, stdout: "", stderr: "timed out" };
    };
    await expect(captureScreenshot("https://example.com/", { exec, lookup: PUBLIC, chrome: "/x/chrome" })).rejects.toMatchObject({ code: "reference-invalid" });
  });

  it("never starts a browser for an address on this machine or the local network", async () => {
    for (const url of ["http://localhost:4400/", "http://127.0.0.1/", "http://10.0.0.5/admin", "http://169.254.169.254/latest/meta-data/", "http://printer.local/"]) {
      const { exec, seen } = browser();
      await expect(captureScreenshot(url, { exec, lookup: PUBLIC, chrome: "/x/chrome" }), url).rejects.toMatchObject({ code: "reference-invalid" });
      expect(seen, url).toEqual([]);
    }
    const { exec, seen } = browser();
    await expect(captureScreenshot("https://rebind.example.com/", { exec, lookup: async () => [{ address: "10.0.0.1" }], chrome: "/x/chrome" })).rejects.toMatchObject({ code: "reference-invalid" });
    expect(seen).toEqual([]);
  });

  it("says so, with what to do, when there is no browser", async () => {
    await expect(captureScreenshot("https://example.com/", { lookup: PUBLIC, chrome: null })).rejects.toMatchObject({
      code: "reference-unavailable",
      message: expect.stringContaining("FACTORY_CHROME"),
    });
  });

  it("refuses output that is not a usable screenshot", async () => {
    const huge = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(9 * 1024 * 1024)]);
    for (const [what, write] of [["a missing file", null], ["text", Buffer.from("<html>")], ["something too big", huge], ["an empty file", Buffer.alloc(0)]] as const) {
      const { exec } = browser(write);
      await expect(captureScreenshot("https://example.com/", { exec, lookup: PUBLIC, chrome: "/x/chrome" }), what).rejects.toMatchObject({ code: "reference-unavailable" });
    }
  });

  it("reports a page that took too long, and a browser that would not start", async () => {
    await expect(captureScreenshot("https://example.com/", { exec: browser(null, 124).exec, lookup: PUBLIC, chrome: "/x/chrome" })).rejects.toMatchObject({ message: "The page took too long to load for a screenshot" });
    await expect(captureScreenshot("https://example.com/", { exec: browser(null, 127).exec, lookup: PUBLIC, chrome: "/x/chrome" })).rejects.toMatchObject({ message: "The browser could not be started" });
  });
});

describe("the browser process", () => {
  it("runs a real program and takes the screenshot it writes", async () => {
    const dir = await tempDir();
    const src = path.join(dir, "shot-source.png");
    await writeFile(src, PNG);
    const script = path.join(dir, "chrome.sh");
    await writeFile(script, ["#!/bin/sh", 'for a in "$@"; do', `  case "$a" in --screenshot=*) cp "${src}" "\${a#--screenshot=}" ;; esac`, "done", ""].join("\n"));
    await chmod(script, 0o755);
    expect(await captureScreenshot("https://example.com/", { lookup: PUBLIC, chrome: script, env: { PATH: "/usr/bin:/bin" } })).toEqual(PNG);
  });

  it("stops everything the browser started when it takes too long, not just the first process", async () => {
    const dir = await tempDir();
    const pidFile = path.join(dir, "helper.pid");
    const script = path.join(dir, "chrome.sh");
    // A helper in the background, as a real browser has, and a main process that never finishes.
    // The timeout is long enough for a busy machine to start the script and write the pid before it fires.
    await writeFile(script, `#!/bin/sh\nsleep 60 &\necho $! > "${pidFile}"\nsleep 60\n`);
    await chmod(script, 0o755);
    await expect(captureScreenshot("https://example.com/", { lookup: PUBLIC, chrome: script, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 3000 })).rejects.toMatchObject({
      code: "reference-unavailable",
      message: expect.stringContaining("too long"),
    });
    const helper = Number((await readFile(pidFile, "utf8")).trim());
    const alive = () => {
      try {
        process.kill(helper, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive()).toBe(false);
  });
});

describe("findChrome", () => {
  it("takes FACTORY_CHROME when it is a real file, and uses nothing else when it is not", async () => {
    const base = await tempDir();
    const fake = path.join(base, "my-chrome");
    await writeFile(fake, "#!/bin/sh\n");
    expect(await findChrome({ FACTORY_CHROME: fake, PATH: "" })).toBe(fake);
    // The person chose a browser, so another one is not quietly used in its place.
    expect(await findChrome({ FACTORY_CHROME: path.join(base, "missing"), PATH: base })).toBeNull();
    expect(await findChrome({ FACTORY_CHROME: "relative/chrome", PATH: "" })).toBeNull();
  });

  it("says which of the two it was when there is no browser", async () => {
    await expect(captureScreenshot("https://example.com/", { lookup: PUBLIC, chrome: null, env: { FACTORY_CHROME: "/nowhere" } })).rejects.toMatchObject({ message: expect.stringContaining("FACTORY_CHROME does not point at a browser") });
  });

  it("looks on the PATH by the usual names when nothing is set", async () => {
    const base = await tempDir();
    const { chmod } = await import("node:fs/promises");
    await writeFile(path.join(base, "chromium"), "#!/bin/sh\n");
    await chmod(path.join(base, "chromium"), 0o755);
    const found = await findChrome({ PATH: base });
    // On a Mac that has Chrome installed, the application is found first, which is also right.
    expect([path.join(base, "chromium"), "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]).toContain(found);
  });
});

describe("captureReferenceThumbnail", () => {
  it("keeps the screenshot as the reference's thumbnail", async () => {
    const h = await FactoryHome.init(path.join(await tempDir(), "home"));
    const ref = await createUrlReference(h, { url: "https://example.com/" });
    const { exec } = browser();
    const next = await captureReferenceThumbnail(h, ref.id, { exec, lookup: PUBLIC, chrome: "/x/chrome" });
    expect(next.thumb).toBe(`${ref.id}/thumb.png`);
  });

  it("only takes one for a reference with a web address", async () => {
    const h = await FactoryHome.init(path.join(await tempDir(), "home"));
    const file = await createFileReference(h, { name: "a.png", data: PNG });
    await expect(captureReferenceThumbnail(h, file.id, { exec: browser().exec, chrome: "/x/chrome" })).rejects.toMatchObject({ code: "reference-invalid" });
    await expect(captureReferenceThumbnail(h, "r-00000000", {})).rejects.toMatchObject({ code: "reference-not-found" });
  });
});
