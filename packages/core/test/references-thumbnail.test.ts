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
  it("runs the browser headless in a profile of its own, pointed at the address the host resolved to", async () => {
    const { exec, seen } = browser();
    const png = await captureScreenshot("https://Example.com/pricing", { exec, lookup: PUBLIC, chrome: "/usr/bin/fake-chrome", env: { PATH: "/usr/bin", HOME: "/home/x" } });
    expect(png).toEqual(PNG);

    const run = seen[0] as Seen;
    expect(run.file).toBe("/usr/bin/fake-chrome");
    expect(run.args).toEqual(
      expect.arrayContaining(["--headless=new", "--disable-extensions", "--disable-background-networking", "--window-size=1280,800", "--host-resolver-rules=MAP example.com 93.184.216.34"]),
    );
    expect(run.args.at(-1)).toBe("https://example.com/pricing"); // the address comes last, so it is never read as an option
    const profile = run.args.find((a) => a.startsWith("--user-data-dir=")) as string;
    expect(profile).toContain("sf-thumb-");
    expect(profile).not.toContain("/home/x"); // not the user's own profile, with its cookies and logins
    expect(run.timeoutMs).toBe(45_000);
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

  it("does not pin a host that is already an address", async () => {
    const { exec, seen } = browser();
    await captureScreenshot("https://93.184.216.34/", { exec, chrome: "/x/chrome" });
    expect(seen[0]?.args.some((a) => a.startsWith("--host-resolver-rules"))).toBe(false);
    const six = browser();
    await captureScreenshot("https://example.com/", { exec: six.exec, lookup: async () => [{ address: "2606:4700::1111" }], chrome: "/x/chrome" });
    expect(six.seen[0]?.args).toContain("--host-resolver-rules=MAP example.com [2606:4700::1111]");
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
    await writeFile(script, `#!/bin/sh\nsleep 60 &\necho $! > "${pidFile}"\nsleep 60\n`);
    await chmod(script, 0o755);
    await expect(captureScreenshot("https://example.com/", { lookup: PUBLIC, chrome: script, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 700 })).rejects.toMatchObject({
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
