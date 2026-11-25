// Proves the package works the way a person gets it: packed, installed into an empty folder, and run.
//
//   node packages/factory/smoke.mjs [--no-build]
//
// It never touches the real home folder: the installed program runs with HOME pointed into the temp folder.
import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const MAX_PACKED_BYTES = 5 * 1024 * 1024;
const tmp = await mkdtemp(path.join(tmpdir(), "sf-smoke-"));
const step = (text) => console.log(`- ${text}`);

function sh(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  assert.equal(res.status, 0, `${cmd} ${args.join(" ")} failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  return res.stdout;
}

try {
  if (!process.argv.includes("--no-build")) {
    step("build");
    sh("node", [path.join(here, "build.mjs")], { cwd: here });
  }

  step("pack");
  const packed = JSON.parse(sh("npm", ["pack", "--pack-destination", tmp, "--json"], { cwd: here }))[0];
  const files = packed.files.map((f) => f.path);
  for (const wanted of ["dist/factory.mjs", "dist/web/index.html", "dist/THIRD-PARTY-NOTICES.txt", "package.json"]) {
    assert.ok(files.includes(wanted), `the package is missing ${wanted}`);
  }
  assert.ok(files.some((f) => /^dist\/web\/assets\/.+\.js$/.test(f)), "the package has no UI script");
  const stray = files.filter((f) => f !== "package.json" && !f.startsWith("dist/"));
  assert.deepEqual(stray, [], "only dist/ and package.json belong in the package");
  assert.deepEqual(files.filter((f) => /\.(map|test\.[jt]s)$|fixtures|\.env|\.secret|\.local/.test(f)), [], "nothing that is a test, a map or a secret belongs in the package");
  assert.ok(packed.size < MAX_PACKED_BYTES, `the package is ${packed.size} bytes, over ${MAX_PACKED_BYTES}`);
  console.log(`  ${packed.filename}: ${files.length} files, ${(packed.size / 1024).toFixed(0)} KiB packed`);

  step("install into an empty folder");
  const app = path.join(tmp, "app");
  await mkdir(app);
  sh("npm", ["install", "--prefix", app, path.join(tmp, packed.filename), "--no-audit", "--no-fund", "--offline", "--ignore-scripts"]);
  const installed = path.join(app, "node_modules", "software-factory");
  assert.deepEqual((await readdir(path.join(app, "node_modules"))).filter((n) => !n.startsWith(".")), ["software-factory"], "the package pulled in other packages");
  const bin = path.join(app, "node_modules", ".bin", "factory");

  step("the program has no trace of the machine it was built on");
  const program = await readFile(path.join(installed, "dist", "factory.mjs"), "utf8");
  for (const local of [path.resolve(here, "../.."), process.env.HOME ?? "/Users/"]) {
    assert.ok(!program.includes(local), `the bundle mentions ${local}`);
  }

  const fakeHome = path.join(tmp, "user-home");
  await mkdir(fakeHome);
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
  delete env.FACTORY_HOME;
  const home = path.join(tmp, "factory-home");
  const factory = (...args) => sh(bin, args, { env, cwd: tmp });

  step("version, init and doctor");
  const version = JSON.parse(await readFile(path.join(here, "package.json"), "utf8")).version;
  assert.equal(factory("--version").trim(), `factory ${version}`);
  assert.match(factory("init", "--home", home), /Created factory/);
  const checks = JSON.parse(spawnSync(bin, ["doctor", "--json", "--home", home], { env, cwd: tmp, encoding: "utf8" }).stdout);
  assert.equal(checks.find((c) => c.id === "node")?.status, "pass", "doctor says this Node is not enough");
  assert.ok(checks.some((c) => c.id === "pinned-tools"), "doctor does not check pinned tools");

  step("serve: the UI comes from inside the package and the API wants the token");
  const server = spawn(bin, ["serve", "--port", "0", "--home", home], { env, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  server.stdout.on("data", (d) => (output += d));
  server.stderr.on("data", (d) => (output += d));
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`serve did not start:\n${output}`)), 20_000);
    const look = () => {
      const m = /Open: (http:\/\/127\.0\.0\.1:\d+\/)#token=(\S+)/.exec(output);
      if (m) {
        clearTimeout(timer);
        resolve({ base: m[1], token: m[2] });
      } else setTimeout(look, 100);
    };
    look();
    server.once("exit", (code) => reject(new Error(`serve exited with ${code}:\n${output}`)));
  });
  try {
    const page = await fetch(url.base);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<div id="root">/);
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    const script = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    assert.ok(script, "index.html names no script");
    assert.equal((await fetch(new URL(script, url.base))).status, 200, "the UI script is not served");

    assert.equal((await fetch(new URL("/api/health", url.base))).status, 401);
    const health = await fetch(new URL("/api/health", url.base), { headers: { authorization: `Bearer ${url.token}` } });
    assert.equal(health.status, 200);
    assert.equal((await health.json()).version, version, "the server does not report the package version");
    const bundle = await fetch(new URL("/api/export/bundle", url.base), { headers: { authorization: `Bearer ${url.token}` } });
    assert.equal(bundle.status, 200);
    assert.equal(new Uint8Array(await bundle.arrayBuffer())[0], 0x1f, "the export is not gzip");
  } finally {
    server.kill("SIGINT");
  }
  const code = await new Promise((resolve) => server.once("exit", resolve));
  assert.equal(code, 0, `serve did not stop cleanly:\n${output}`);

  step("export, import on a fresh home, and doctor there");
  const bundlePath = path.join(tmp, "out.tar.gz");
  factory("export", "--home", home, "--out", bundlePath);
  assert.ok((await stat(bundlePath)).size > 0);
  const second = path.join(tmp, "second-home");
  assert.match(factory("import", bundlePath, "--home", second), /Imported \d+ files/);
  assert.match(factory("tools", "--home", second), /node\s+\d/);

  console.log("The package works.");
} finally {
  await rm(tmp, { recursive: true, force: true });
}
