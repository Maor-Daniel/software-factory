// Builds the publishable package: one bundled program with every dependency inside it, and the web UI beside it.
//
//   packages/factory/dist/factory.mjs    the `factory` command (core, server and CLI, bundled)
//   packages/factory/dist/web/           the built UI, served by `factory serve`
//
// The package has no dependencies of its own to install, so `npx` fetches one folder and nothing else.
import { spawnSync } from "node:child_process";
import { chmod, cp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const dist = path.join(here, "dist");
const { version } = JSON.parse(await readFile(path.join(here, "package.json"), "utf8"));

await rm(dist, { recursive: true, force: true });

// The UI first, so a failed UI build stops here and no half package is left behind.
const web = spawnSync("npm", ["run", "build", "-w", "@factory/web"], { cwd: root, stdio: "inherit" });
if (web.status !== 0) {
  console.error("The web UI did not build.");
  process.exit(web.status ?? 1);
}
await cp(path.join(root, "packages/web/dist"), path.join(dist, "web"), { recursive: true });

const result = await build({
  // Paths in the metafile are relative to this, so the licence lookup below does not depend on where the build was started from.
  absWorkingDir: root,
  entryPoints: [path.join(root, "packages/cli/src/main.ts")],
  outfile: path.join(dist, "factory.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // The bundle is ESM, and a few dependencies still call require().
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __sfCreateRequire } from 'node:module';\nconst require = __sfCreateRequire(import.meta.url);" },
  define: { __FACTORY_VERSION__: JSON.stringify(version) },
  metafile: true,
  logLevel: "warning",
});
await chmod(path.join(dist, "factory.mjs"), 0o755);

// The licence of every package that went into the bundle, as the licences ask: kept with the program that contains the code.
const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  const at = input.lastIndexOf("node_modules/");
  if (at === -1) continue;
  const parts = input.slice(at + "node_modules/".length).split("/");
  const name = parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
  packages.set(name, path.resolve(root, input.slice(0, at + "node_modules/".length) + name));
}
// Some packages ship a file with their own dependencies already folded in (tar does). Their dependencies are listed too.
const queue = [...packages];
while (queue.length > 0) {
  const [, folder] = queue.shift();
  const meta = JSON.parse(await readFile(path.join(folder, "package.json"), "utf8"));
  for (const dep of Object.keys(meta.dependencies ?? {})) {
    if (packages.has(dep)) continue;
    const found = [path.join(folder, "node_modules", dep), path.join(root, "node_modules", dep)];
    const at = (await Promise.all(found.map((f) => readFile(path.join(f, "package.json")).then(() => f, () => null)))).find(Boolean);
    if (!at) throw new Error(`Cannot find ${dep}, a dependency of ${meta.name}, to list its licence`);
    packages.set(dep, at);
    queue.push([dep, at]);
  }
}
const notices = [];
for (const [name, folder] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
  const meta = JSON.parse(await readFile(path.join(folder, "package.json"), "utf8"));
  const licenseFile = (await readdir(folder)).find((f) => /^licen[cs]e(\.(md|txt))?$/i.test(f));
  const text = licenseFile ? (await readFile(path.join(folder, licenseFile), "utf8")).trim() : `Licence: ${meta.license ?? "not stated"}`;
  notices.push(`${name} ${meta.version} (${meta.license ?? "licence not stated"})\n${"-".repeat(60)}\n${text}\n`);
}
await writeFile(path.join(dist, "THIRD-PARTY-NOTICES.txt"), `The licences of the packages bundled into factory.mjs.\n\n${notices.join("\n\n")}`);

// Say what went in, so a change in size is noticed.
const bundle = await readFile(path.join(dist, "factory.mjs"), "utf8");
await writeFile(path.join(dist, "BUILD.txt"), `software-factory ${version}\nbundle ${bundle.length} bytes\n${packages.size} bundled packages\n`);
console.log(`Built ${path.relative(root, dist)} (${(bundle.length / 1024).toFixed(0)} KiB program, ${packages.size} packages, ${version})`);
