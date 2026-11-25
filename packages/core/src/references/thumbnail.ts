import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { findOnPath } from "../doctor";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import type { ExecFn } from "../missions/firstmate/scripts";
import type { Reference } from "../schemas";
import { startGuard } from "./guard";
import { type IsPublic, type Lookup, resolvePublicTarget } from "./net";
import { getReference, setReferenceThumbnail } from "./store";

/** A browser that can take a screenshot from the command line. No library is needed, only Chrome, Chromium, Edge or Brave. */
const APP_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
];
const ON_PATH = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "chrome"];

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_SHOT_BYTES = 8 * 1024 * 1024;

/**
 * The browser to take screenshots with. FACTORY_CHROME is taken as the person's own choice: when it is set, it is used or nothing is,
 * and the factory does not quietly use some other browser in its place.
 */
export async function findChrome(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const fromEnv = env.FACTORY_CHROME;
  if (fromEnv) return path.isAbsolute(fromEnv) && (await stat(fromEnv).then((s) => s.isFile(), () => false)) ? fromEnv : null;
  for (const p of APP_PATHS) if (await stat(p).then((s) => s.isFile(), () => false)) return p;
  for (const name of ON_PATH) {
    const found = await findOnPath(name, env.PATH ?? "");
    if (found) return found;
  }
  return null;
}

/**
 * Runs the browser in a process group of its own. A browser is a tree of processes, and killing only the first one on a timeout leaves
 * the rest running and writing into the profile folder that is about to be deleted. So the whole group goes, on a timeout and afterwards.
 */
const runBrowser: ExecFn = (file, args, opts) =>
  new Promise((resolve) => {
    const child = spawn(file, args, { env: opts.env, cwd: opts.cwd, detached: process.platform !== "win32", stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    let timedOut = false;
    const killTree = () => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, opts.timeoutMs);
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout: "", stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      killTree();
      resolve({ code: timedOut ? 124 : (code ?? 1), stdout: "", stderr });
    });
  });

export interface CaptureOptions {
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
  lookup?: Lookup;
  /** Whether an address counts as public. Only tests replace this, to let a stand-in server on this machine play the part of one. */
  isPublic?: IsPublic;
  /** Which browser to use. Null says there is none. Left out, one is looked for. */
  chrome?: string | null;
  timeoutMs?: number;
}

/** A host from a page, made safe to show: plain printable characters only, and not long. */
const shown = (host: string) => host.replace(/[^\x20-\x7e]/g, "?").slice(0, 80);

/**
 * A screenshot of a public web page, as PNG bytes.
 *
 * The page runs in a browser with an empty profile of its own that is thrown away afterwards, so it sees none of the user's cookies or logins.
 * The address is checked first (see resolvePublicTarget), and then the browser can reach nothing except a proxy of ours (see guard.ts) that holds
 * every request it makes to the same rule. That covers a redirect, a picture or a frame that points at this machine or the local network, which
 * the first check alone would not. If the page tried, no screenshot is kept, because it would show whatever answered.
 */
export async function captureScreenshot(url: string, opts: CaptureOptions = {}): Promise<Buffer> {
  const env = opts.env ?? process.env;
  const target = await resolvePublicTarget(url, opts.lookup, opts.isPublic);
  const chrome = opts.chrome === undefined ? await findChrome(env) : opts.chrome;
  if (!chrome) {
    throw new FactoryError(
      "reference-unavailable",
      env.FACTORY_CHROME
        ? "FACTORY_CHROME does not point at a browser the factory can run, so no screenshot can be taken. Fix it, or upload a screenshot instead"
        : "No Chrome, Chromium or Edge was found, so no screenshot can be taken. Install one, set FACTORY_CHROME to its path, or upload a screenshot instead",
    );
  }

  const dir = await mkdtemp(path.join(tmpdir(), "sf-thumb-"));
  const guard = await startGuard({ lookup: opts.lookup, isPublic: opts.isPublic });
  try {
    const shot = path.join(dir, "shot.png");
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--mute-audio",
      `--user-data-dir=${path.join(dir, "profile")}`,
      "--window-size=1280,800",
      "--virtual-time-budget=6000",
      // Everything the browser asks for goes to the guard. Without the bypass rule it would skip the proxy for localhost and the like, which
      // are exactly the addresses to refuse. The resolver rule is the second lock: the browser cannot look up a name on its own, so it has no
      // way to connect directly even if something asked it to. Only the guard itself, on 127.0.0.1, is left out of that.
      `--proxy-server=http://127.0.0.1:${guard.port}`,
      "--proxy-bypass-list=<-loopback>",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--disable-quic",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      `--screenshot=${shot}`,
      target.href,
    ];
    // The browser gets only what it needs to start. Nothing of the factory's own environment goes with it.
    const minimal: NodeJS.ProcessEnv = { PATH: env.PATH, HOME: env.HOME, TMPDIR: env.TMPDIR, LANG: env.LANG };
    const res = await (opts.exec ?? runBrowser)(chrome, args, { env: minimal, cwd: dir, timeoutMs: opts.timeoutMs ?? 45_000 });

    const first = guard.refused[0];
    if (first) {
      throw new FactoryError(
        "reference-invalid",
        `The page tried to load something from ${shown(first.host)}, which is not on the public internet, so no screenshot was kept. Upload a screenshot instead`,
      );
    }
    if (res.code === 124) throw new FactoryError("reference-unavailable", "The page took too long to load for a screenshot");
    if (res.code === 127) throw new FactoryError("reference-unavailable", "The browser could not be started");

    let png: Buffer;
    try {
      png = await readFile(shot);
    } catch {
      throw new FactoryError("reference-unavailable", "The browser did not produce a screenshot of that page");
    }
    if (png.length > MAX_SHOT_BYTES || !png.subarray(0, 8).equals(PNG)) {
      throw new FactoryError("reference-unavailable", "The browser produced something that is not a usable screenshot");
    }
    return png;
  } finally {
    await guard.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/** Take a screenshot of a reference's web address and keep it as its thumbnail. */
export async function captureReferenceThumbnail(home: FactoryHome, id: string, opts: CaptureOptions = {}): Promise<Reference> {
  const ref = await getReference(home, id);
  if (!ref.url) throw new FactoryError("reference-invalid", "Only a reference with a web address can have a screenshot taken");
  return setReferenceThumbnail(home, id, await captureScreenshot(ref.url, opts));
}
