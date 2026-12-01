import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  ActivityService,
  ClaudeLoginReader,
  ExportBlockedError,
  FactoryError,
  FIRSTMATE_PINNED,
  FactoryHome,
  FirstmateRunner,
  GitActions,
  GithubClient,
  type Inventory,
  MAX_UPLOAD_BYTES,
  Organizer,
  type OrganizePreview,
  type SkillScope,
  type SkillsContext,
  type ToolState,
  accountOverview,
  adoptAccountItem,
  adoptSkill,
  captureReferenceThumbnail,
  claudeConfigDir,
  cleanTags,
  createFileReference,
  createGate,
  createNewProject,
  createUrlReference,
  defaultGlobalSkillsDir,
  deleteReference,
  exportHome,
  firstmateRoot,
  getLocalPaths,
  importBundle,
  installAccountItem,
  installFirstmate,
  installSkill,
  inventory,
  listItems,
  listProjects,
  listReferences,
  pinTools,
  previewExport,
  pullAccountItem,
  readSettings,
  recordPlugins,
  readStageEvents,
  readStagesConfig,
  referenceUsage,
  foldEvents,
  registerProject,
  reindex,
  runDoctor,
  toolReport,
  uninstallAccountItem,
  uninstallSkill,
  updateMissionsSettings,
} from "@factory/core";
import { loadOrCreateToken, startServer } from "@factory/server";

/** What the command line needs from the machine around it. Tests replace these. */
export interface Deps {
  /** Open an address in the person's own browser. */
  openBrowser?: (url: string) => Promise<void>;
}

/** Hand an address to the browser the person normally uses, with no shell in between. */
export function openBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const [cmd, args]: [string, string[]] = platform === "darwin" ? ["open", [url]] : platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true }, (err) => (err ? reject(new Error(`Could not start ${cmd}: ${err.message}`)) : resolve()));
  });
}

export interface IO {
  out(line: string): void;
  err(line: string): void;
}

const USAGE = `factory <command> [options]

Commands:
  init                     Create a new factory home
  serve [--port N]         Start the local web UI (binds to 127.0.0.1 only)
  stop                     Stop a factory that Redeploy (or serve) started, using the pid it wrote in the home
  open [--port N]          Open the running factory in your browser, already signed in (--print shows the address instead)
  export [--out FILE]      Write a portable bundle (.tar.gz) of the home
         [--dry-run]       Show what the bundle would hold and what the secret scan says, and write nothing
         [--allow-secrets] Export even if the secret scan finds something
  import <bundle>          Restore a bundle into an empty --home
  doctor [--json]          Check this machine for the tools the factory uses
  tools                    Show the versions of the outside tools against the ones pinned in the home
  tools pin                Pin the versions in use now, so an export carries them and doctor can warn when one moves
  reindex                  Rebuild the SQLite index from the files
  organize <folder>        Sort the files of a folder into sub-folders by kind (Presentations, Documents, Chats, Code and so on)
         [--dry-run]       Show what would move, and move nothing
         [--yes]           Move the files. Without it, only the list is shown
  organize undo <folder>   Put back what the last organize of that folder moved
  project add <path>       Register a git checkout as a project (--name NAME to override)
  project new <name>       Start a project from nothing: a folder, git, a private GitHub repository, the push, and the project
         --parent DIR      The folder to make it in (it must not be a git checkout)
         --owner OWNER     The GitHub account or organisation to create the repository under
         [--idea TEXT]     What it is for, which goes into the README
  project list             List registered projects
  skills list              Show every skill in the global and project skill folders
  skills adopt <name>      Copy an existing skill into the factory
  skills install <name>    Copy a factory skill into its skill folder (--overwrite to replace edits)
  skills uninstall <name>  Remove an installed skill (--force to discard edits)
  missions status          Check what is needed to run missions (firstmate, tmux, treehouse, jq, the agent)
  missions setup           Fetch firstmate into the factory (a deliberate step: it is third-party code the factory will run)
  missions enable-real-workers --yes
                           Allow real coding agents to run as workers (read the warning it prints first)
  refs list [--tag T]      List the design references
  refs add <url|file>      Keep a web page (with a screenshot) or an image, PDF or video: --title, --tag a,b, --note, --kind, --no-thumb
  refs rm <id>             Delete a reference (--force when an item uses it)
  activity [--project N]   Show GitHub Actions runs and factory events in one timeline (--source ci|factory, --limit N)
  activity refresh         Ask GitHub for the latest runs now
  claude status            Show the Claude login, what the account holds and what the factory carries from it
  claude adopt <id>        Copy a file from the account into the factory (claude-md, agent:NAME or command:PATH)
  claude pull <id>         Take the account's current file into the factory (--overwrite to replace factory edits)
  claude install <id>      Write a factory file into the account (--overwrite to replace edits, a copy is kept)
  claude uninstall <id>    Remove a file the factory installed (--force to discard edits, a copy is kept)
  claude plugins record    Write down which plugins are installed, so an export says what to install elsewhere
  gate daemon start|stop|status
                           Run, stop or check the no-mistakes daemon the factory owns (stop --force ends runs in progress)
  items list [--project N] Show work items and where they are in the pipeline

Options:
  -v, --version            Print the version
  --home DIR               Factory home (default: $FACTORY_HOME or ~/.software-factory)
  --project NAME           Use a project's skills instead of the global ones
  -h, --help               Show this help
`;

function formatInventory(inv: Inventory, only: SkillScope): string[] {
  const lines: string[] = [];
  const key = JSON.stringify(only);
  for (const info of inv.scopes.filter((s) => JSON.stringify(s.scope) === key)) {
    const title = info.scope.kind === "global" ? "global" : info.scope.project;
    lines.push(`${title}  (${info.targetDir ?? "no checkout on this machine"})`);
    const rows = inv.rows.filter((r) => JSON.stringify(r.scope) === key);
    if (rows.length === 0) lines.push("  (no skills)");
    for (const r of rows) {
      const state = r.state ?? "-";
      const text = r.description ?? r.problems[0] ?? r.note ?? "";
      const short = text.length > 60 ? `${text.slice(0, 57)}...` : text;
      lines.push(`  ${r.name.padEnd(24)} ${r.source.padEnd(13)} ${state.padEnd(13)} ${short}`);
    }
  }
  return lines;
}

/** What a preview of organizing a folder says, as lines of text. */
export function organizeLines(p: OrganizePreview): string[] {
  if (p.blocked !== null) return [p.blocked];
  if (p.tooMany) return [`${p.folder} has more than ${p.limit} files. Organize a smaller folder.`];
  const lines: string[] = [];
  if (p.moves.length === 0) lines.push(`Nothing to move in ${p.folder}.`);
  else {
    lines.push(`${p.moves.length} ${p.moves.length === 1 ? "file" : "files"} in ${p.folder} would move:`);
    for (const m of p.moves) lines.push(`  ${m.from}  ->  ${m.to}`);
    lines.push(Object.entries(p.counts).map(([folder, n]) => `${folder}: ${n}`).join(", "));
  }
  if (p.skippedCount > 0) lines.push(`${p.skippedCount} stay where they are${p.skipped.length > 0 ? `, for example ${p.skipped[0]?.path} (${p.skipped[0]?.reason})` : ""}.`);
  for (const w of p.warnings) lines.push(`Note: ${w}`);
  return lines;
}

export function resolveHome(flag: string | undefined, env: NodeJS.ProcessEnv): string {
  return path.resolve(flag ?? env.FACTORY_HOME ?? path.join(homedir(), ".software-factory"));
}

/** Set when the package is built (see packages/factory/build.mjs). Left alone when the sources run directly. */
declare const __FACTORY_VERSION__: string | undefined;
export const VERSION = typeof __FACTORY_VERSION__ === "string" ? __FACTORY_VERSION__ : "dev";

/**
 * Where the built web UI is. The published package has it next to the program in `web/`, and a checkout has it in `packages/web/dist`.
 * The first one that has an index.html is used, and none means the API runs without a UI.
 */
export function findWebRoot(moduleDir: string, exists: (file: string) => boolean = existsSync): string | undefined {
  for (const dir of [path.join(moduleDir, "web"), path.resolve(moduleDir, "../../web/dist")]) {
    if (exists(path.join(dir, "index.html"))) return dir;
  }
  return undefined;
}

const defaultWebRoot = () => findWebRoot(path.dirname(fileURLToPath(import.meta.url)));

/** Run a command and return the process exit code. `serve` resolves only after SIGINT/SIGTERM. */
export async function run(argv: string[], io: IO, env: NodeJS.ProcessEnv = process.env, deps: Deps = {}): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        home: { type: "string" },
        out: { type: "string" },
        port: { type: "string" },
        json: { type: "boolean" },
        project: { type: "string" },
        source: { type: "string" },
        limit: { type: "string" },
        title: { type: "string" },
        tag: { type: "string" },
        note: { type: "string" },
        kind: { type: "string" },
        "no-thumb": { type: "boolean" },
        name: { type: "string" },
        parent: { type: "string" },
        owner: { type: "string" },
        idea: { type: "string" },
        overwrite: { type: "boolean" },
        force: { type: "boolean" },
        yes: { type: "boolean" },
        "allow-secrets": { type: "boolean" },
        "dry-run": { type: "boolean" },
        print: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (err) {
    io.err(`error: ${(err as Error).message}`);
    io.err(USAGE);
    return 2;
  }

  const [command, ...rest] = parsed.positionals;
  const { values } = parsed;
  if (values.version) {
    io.out(`factory ${VERSION}`);
    return 0;
  }
  if (values.help || command === undefined || command === "help") {
    io.out(USAGE);
    return command === undefined && !values.help ? 2 : 0;
  }
  const homeDir = resolveHome(values.home, env);

  try {
    switch (command) {
      case "init": {
        const home = await FactoryHome.init(homeDir);
        io.out(`Created factory ${home.manifest.id} at ${home.root}`);
        return 0;
      }

      case "open": {
        const home = await FactoryHome.open(homeDir);
        const port = values.port === undefined ? (await readSettings(home)).port : Number(values.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          io.err(`error: invalid port: ${values.port}`);
          return 2;
        }
        const token = await loadOrCreateToken(home);
        // Ask the server with this home's own token, so a page is only opened when it is this factory that answers.
        const status = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) }).then(
          (res) => res.status,
          () => null,
        );
        if (status === null) {
          io.err(`error: the factory is not running on port ${port}. Start it with \`factory serve\`, or give the port with --port.`);
          return 1;
        }
        if (status !== 200) {
          io.err(`error: port ${port} answers, but it does not accept this home's token. It is another factory or another program. Give the right port with --port.`);
          return 1;
        }
        const url = `http://127.0.0.1:${port}/#token=${token}`;
        if (values.print) {
          io.out(url);
          return 0;
        }
        try {
          await (deps.openBrowser ?? openBrowser)(url);
        } catch (err) {
          io.err(`error: ${(err as Error).message}. \`factory open --print\` shows the address to open yourself.`);
          return 1;
        }
        io.out(`Opened the factory on port ${port} in your browser.`);
        return 0;
      }

      case "serve": {
        const home = await FactoryHome.open(homeDir);
        const settings = await readSettings(home);
        const port = values.port === undefined ? settings.port : Number(values.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          io.err(`error: invalid port: ${values.port}`);
          return 2;
        }
        const server = await startServer({
          home,
          port,
          webRoot: defaultWebRoot(),
          globalSkillsDir: defaultGlobalSkillsDir(env),
          version: VERSION,
        });
        // `factory stop` reads this, because a server that Redeploy started has no terminal to press Ctrl+C in.
        const pidFile = home.resolve(".local", "serve.pid");
        await mkdir(path.dirname(pidFile), { recursive: true });
        await writeFile(pidFile, `${process.pid}\n`);
        io.out(`Factory running. Open: ${server.url}`);
        io.out("The part after # is the page's local sign-in token (not a Claude or Anthropic key), so keep it private. Press Ctrl+C to stop.");
        await new Promise<void>((resolve) => {
          process.once("SIGINT", resolve);
          process.once("SIGTERM", resolve);
        });
        await server.close();
        // Only remove the file if it is still ours: a replacement may already have written its own.
        if ((await readFile(pidFile, "utf8").catch(() => "")).trim() === String(process.pid)) await rm(pidFile, { force: true });
        return 0;
      }

      case "stop": {
        const pidFile = path.join(homeDir, ".local", "serve.pid");
        const pid = Number((await readFile(pidFile, "utf8").catch(() => "")).trim());
        if (!Number.isInteger(pid) || pid <= 1) {
          io.err(`error: no running factory is recorded for ${homeDir}. Stop one that runs in a terminal with Ctrl+C.`);
          return 1;
        }
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          await rm(pidFile, { force: true });
          io.out(`The factory (pid ${pid}) was not running. Removed the stale record.`);
          return 0;
        }
        for (let i = 0; i < 100; i++) {
          try {
            process.kill(pid, 0);
          } catch {
            io.out(`Stopped the factory (pid ${pid}).`);
            return 0;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        io.err(`error: the factory (pid ${pid}) is still running after 10 seconds.`);
        return 1;
      }

      case "export": {
        const home = await FactoryHome.open(homeDir);
        if (values["dry-run"]) {
          const preview = await previewExport(home);
          for (const p of preview.parts) io.out(`${p.name.padEnd(16)} ${String(p.files).padStart(5)} files  ${String(p.bytes).padStart(10)} bytes`);
          io.out(`${"Total".padEnd(16)} ${String(preview.files).padStart(5)} files  ${String(preview.bytes).padStart(10)} bytes`);
          io.out(`Left out on purpose: ${preview.left_out.length > 0 ? preview.left_out.join(", ") : "nothing here"}`);
          if (preview.findings.length === 0) {
            io.out("The secret scan found nothing, so an export would go through.");
            return 0;
          }
          for (const f of preview.findings) io.out(`Secret scan: ${f.path}:${f.line} (${f.rule})`);
          io.out("An export would be refused until those are removed. --allow-secrets overrides that.");
          return 1;
        }
        const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
        const result = await exportHome(home, {
          out: values.out ?? path.resolve(`factory-export-${stamp}.tar.gz`),
          allowSecrets: values["allow-secrets"] === true,
        });
        io.out(`Exported ${result.files} files (${result.bytes} bytes) to ${result.out}`);
        return 0;
      }

      case "import": {
        const bundle = rest[0];
        if (!bundle) {
          io.err("error: import needs a bundle path");
          return 2;
        }
        const result = await importBundle(bundle, { target: homeDir });
        io.out(`Imported ${result.files} files into ${result.home.root}`);
        if (result.unmapped.length > 0) {
          io.out(`These projects need a local checkout on this machine: ${result.unmapped.join(", ")}`);
        }
        io.out("Run `factory doctor` to check this machine.");
        return 0;
      }

      case "doctor": {
        let home: FactoryHome | undefined;
        try {
          home = await FactoryHome.open(homeDir);
        } catch (err) {
          if (!(err instanceof FactoryError && err.code === "home-missing")) throw err;
        }
        const results = await runDoctor(home);
        if (values.json) {
          io.out(JSON.stringify(results, null, 2));
        } else {
          const mark = { pass: "ok  ", warn: "warn", fail: "FAIL" } as const;
          for (const r of results) io.out(`${mark[r.status]}  ${r.id.padEnd(13)} ${r.detail}`);
        }
        return results.some((r) => r.status === "fail") ? 1 : 0;
      }

      case "tools": {
        const home = await FactoryHome.open(homeDir);
        if (rest[0] !== undefined && rest[0] !== "pin") {
          io.err("error: use `tools` or `tools pin`");
          return 2;
        }
        const rows = rest[0] === "pin" ? await pinTools(home, { env }) : await toolReport(home, { env });
        const text: Record<ToolState, string> = { same: "ok", changed: "CHANGED", missing: "pinned, not installed here", "not-pinned": "not pinned", absent: "not installed" };
        for (const r of rows) io.out(`${r.name.padEnd(12)} ${(r.now ?? "-").padEnd(14)} pinned ${(r.pinned ?? "-").padEnd(14)} ${text[r.state]}`);
        if (rest[0] === "pin") io.out("Pinned. The versions are in factory.json and travel with an export.");
        else if (rows.some((r) => r.state === "changed" || r.state === "missing")) io.out("Something moved since the versions were pinned. Check it, then run `factory tools pin`.");
        return 0;
      }

      case "reindex": {
        const home = await FactoryHome.open(homeDir);
        const r = await reindex(home);
        io.out(`Indexed ${r.projects} projects, ${r.references} references, ${r.events} events`);
        return 0;
      }

      case "organize": {
        const undo = rest[0] === "undo";
        const target = undo ? rest[1] : rest[0];
        if (!target) {
          io.err(`error: organize needs the folder to organize, or \`organize undo <folder>\``);
          return 2;
        }
        const organizer = new Organizer();
        if (undo) {
          const r = await organizer.undo(target);
          io.out(`Put back ${r.restored} ${r.restored === 1 ? "file" : "files"}`);
          for (const s of r.skipped) io.out(`  left: ${s.path} (${s.reason})`);
          return r.skipped.length > 0 ? 1 : 0;
        }
        const preview = await organizer.preview(target);
        for (const line of organizeLines(preview)) io.out(line);
        if (preview.blocked !== null || preview.tooMany) return 1;
        if (preview.moves.length === 0) return 0;
        if (values["dry-run"] === true) return 0;
        if (values.yes !== true) {
          io.out("");
          io.out("Nothing was moved. Run it again with --yes to move these files. `factory organize undo` puts them back.");
          return 0;
        }
        const r = await organizer.apply(target, { fingerprint: preview.fingerprint });
        io.out("");
        io.out(`Moved ${r.moved} of ${r.total} ${r.total === 1 ? "file" : "files"}. \`factory organize undo ${target}\` puts them back.`);
        if (r.failure) {
          io.err(`error: stopped at ${r.failure.path}: ${r.failure.message}`);
          return 1;
        }
        return 0;
      }

      case "project": {
        const [sub, target] = rest;
        const home = await FactoryHome.open(homeDir);
        if (sub === "add") {
          if (!target) {
            io.err("error: project add needs the path of a git checkout");
            return 2;
          }
          const project = await registerProject(home, target, { name: values.name });
          io.out(`Registered ${project.name} (${project.remote}, default branch ${project.default_branch})`);
          return 0;
        }
        if (sub === "new") {
          if (!target || !values.parent || !values.owner) {
            io.err("error: project new needs a name, --parent DIR and --owner OWNER");
            return 2;
          }
          const res = await createNewProject(home, new GitActions({ env }), { name: target, parent: path.resolve(values.parent), owner: values.owner, idea: values.idea }, { env });
          io.out(`Started ${res.project.name} in ${res.folder} (${res.remote}, private)`);
          io.out(`Done: ${res.done.join(", ")}${res.skipped.length > 0 ? `. Already there: ${res.skipped.join(", ")}` : ""}`);
          return 0;
        }
        if (sub === "list") {
          const [projects, paths] = await Promise.all([listProjects(home), getLocalPaths(home)]);
          if (projects.length === 0) io.out("No projects yet. Add one with `factory project add <path>`");
          for (const p of projects) io.out(`${p.name.padEnd(24)} ${p.remote}  ${paths[p.name] ?? "(no checkout on this machine)"}`);
          return 0;
        }
        io.err("error: use `project add <path>`, `project new <name>` or `project list`");
        return 2;
      }

      case "skills": {
        const [sub, skill] = rest;
        const home = await FactoryHome.open(homeDir);
        const ctx: SkillsContext = { home, globalDir: defaultGlobalSkillsDir(env) };
        const scope: SkillScope = values.project ? { kind: "project", project: values.project } : { kind: "global" };

        if (sub === "list") {
          const inv = await inventory(ctx);
          for (const line of formatInventory(inv, scope)) io.out(line);
          return 0;
        }
        if (sub === "adopt" || sub === "install" || sub === "uninstall") {
          if (!skill) {
            io.err(`error: skills ${sub} needs a skill name`);
            return 2;
          }
          try {
            if (sub === "adopt") {
              await adoptSkill(ctx, scope, skill);
              io.out(`Adopted ${skill} into the factory`);
            } else if (sub === "install") {
              const result = await installSkill(ctx, scope, skill, { overwrite: values.overwrite === true });
              io.out(
                result.written
                  ? `Installed ${skill} into ${result.plan.targetPath}`
                  : `${skill} is already up to date in ${result.plan.targetPath}`,
              );
            } else {
              const result = await uninstallSkill(ctx, scope, skill, { force: values.force === true });
              io.out(result.removed ? `Removed ${skill} from its skill folder` : `${skill} was not installed`);
            }
            return 0;
          } catch (err) {
            if (err instanceof FactoryError && err.code === "skill-conflict") {
              io.err(`error: ${err.message}`);
              io.err(sub === "install" ? "Re-run with --overwrite to replace it." : "Re-run with --force to discard the changes.");
              return 1;
            }
            throw err;
          }
        }
        io.err("error: use `skills list`, `skills adopt <name>`, `skills install <name>` or `skills uninstall <name>`");
        return 2;
      }

      case "missions": {
        const [sub] = rest;
        const home = await FactoryHome.open(homeDir);
        const runner = new FirstmateRunner({ home, env, gate: createGate(home, { env, skillsDir: defaultGlobalSkillsDir() }).setup });

        if (sub === "status") {
          const checks = await runner.preflight();
          for (const c of checks) io.out(`${c.ok ? "ok  " : c.required ? "FAIL" : "warn"}  ${c.id.padEnd(13)} ${c.detail}`);
          const m = (await readSettings(home)).missions;
          io.out(`harness: ${m.harness}   real workers enabled: ${m.real_workers_confirmed ? "yes" : "no"}   permission mode: ${m.permission_mode}   supervised by: ${m.supervision === "first-mate" ? "a first mate" : "the factory"}`);
          return checks.some((c) => c.required && !c.ok) ? 1 : 0;
        }

        if (sub === "setup") {
          const root = firstmateRoot(home, env);
          io.out(`Fetching firstmate into ${root}`);
          const res = await installFirstmate(home, { env });
          io.out(
            res.installed
              ? `Installed firstmate at commit ${res.commit}. It is third-party code that the factory will run, so review it first: ${res.root}`
              : `firstmate is already installed at commit ${res.commit}`,
          );
          if (!res.atVerifiedCommit) {
            io.out(`Warning: this is not the commit the adapter was verified against (${FIRSTMATE_PINNED}). Behaviour may differ from docs/adapter-contracts.md.`);
          }
          io.out("Next: `factory missions status`");
          return 0;
        }

        if (sub === "enable-real-workers") {
          io.out("Real workers are coding agents (for example Claude Code) that firstmate starts and leaves running unattended.");
          io.out("Starting one edits trust entries in ~/.claude.json, and the agent can change files and run commands in its own worktree.");
          if (!values.yes) {
            io.err("Nothing was changed. Re-run with --yes to allow it.");
            return 2;
          }
          await updateMissionsSettings(home, { real_workers_confirmed: true });
          io.out("Real workers are enabled. Claude Code keeps its permission prompts on unless you set permission_mode to skip-permissions in config/settings.yaml.");
          return 0;
        }

        if (sub === "first-mate") {
          const [, action] = rest;
          if (action === "off") {
            await updateMissionsSettings(home, { supervision: "factory" });
            io.out("The factory supervises the workers itself again. A first mate that is running is stopped by the server within moments.");
            return 0;
          }
          if (action === "on") {
            io.out("The first mate is a Claude Code session that supervises the workers, on your claude.ai subscription, with shell access and Claude Code's own auto permission mode.");
            io.out("It starts while there is work and stops when there is none. It tears down finished workers and reports what needs you, and it is told never to answer a worker for you, but it is an AI and that is a request, not a guard.");
            io.out("Its own folder is trusted once in Claude Code, which adds an entry to ~/.claude.json. The factory shows that one question on the first mate screen.");
            if (!values.yes) {
              io.err("Nothing was changed. Re-run with --yes to turn it on.");
              return 2;
            }
            const checks = new Map([...(await runner.preflight()), ...(await runner.firstMateChecks())].map((c) => [c.id, c]));
            const blocking = [...checks.values()].filter((c) => c.required && !c.ok && /^(?:first-mate|claude)/.test(c.id));
            if (blocking.length > 0) {
              for (const c of blocking) io.err(`${c.id}: ${c.detail}`);
              io.err("Nothing was changed.");
              return 1;
            }
            await updateMissionsSettings(home, { supervision: "first-mate" });
            io.out("The first mate is turned on. It starts when the next worker does. Switch back with `missions first-mate off`.");
            return 0;
          }
          io.err("error: use `missions first-mate on --yes` or `missions first-mate off`");
          return 2;
        }

        io.err("error: use `missions status`, `missions setup`, `missions enable-real-workers --yes` or `missions first-mate on|off`");
        return 2;
      }

      case "refs": {
        const [sub, arg] = rest;
        const home = await FactoryHome.open(homeDir);

        if (sub === "list") {
          const wanted = values.tag ? cleanTags(values.tag) : [];
          const refs = (await listReferences(home)).filter((r) => wanted.every((t) => r.tags.includes(t)));
          if (refs.length === 0) io.out("No references yet. Add one with `refs add <url|file>` or in the web UI.");
          for (const r of refs) io.out(`${r.id}  ${r.kind.padEnd(6)} ${r.title}${r.tags.length > 0 ? `  [${r.tags.join(", ")}]` : ""}  ${r.url ?? r.file ?? ""}${r.thumb ? "  (screenshot)" : ""}`);
          return 0;
        }

        if (sub === "add" && arg) {
          const common = { title: values.title, kind: values.kind, tags: values.tag, note: values.note };
          if (/^https?:\/\//i.test(arg)) {
            let ref = await createUrlReference(home, { url: arg, ...common });
            io.out(`Kept ${ref.id}: ${ref.title}`);
            if (!values["no-thumb"]) {
              try {
                ref = await captureReferenceThumbnail(home, ref.id, { env });
                io.out("Took a screenshot");
              } catch (err) {
                if (!(err instanceof FactoryError)) throw err;
                io.out(`No screenshot: ${err.message}`);
              }
            }
            return 0;
          }
          const info = await stat(arg).catch(() => null);
          if (!info?.isFile()) {
            io.err(`error: ${arg} is neither a web address nor a file`);
            return 1;
          }
          if (info.size > MAX_UPLOAD_BYTES) {
            io.err("error: that file is larger than the library keeps");
            return 1;
          }
          const ref = await createFileReference(home, { name: path.basename(arg), data: await readFile(arg), ...common });
          io.out(`Kept ${ref.id}: ${ref.title} (${ref.kind})`);
          return 0;
        }

        if (sub === "rm" && arg) {
          const used = (await referenceUsage(home))[arg] ?? [];
          if (used.length > 0 && !values.force) {
            io.err(`error: ${used.length === 1 ? "one item uses" : `${used.length} items use`} this reference: ${used.map((u) => u.title).join(", ")}. Use --force to delete it anyway.`);
            return 1;
          }
          await deleteReference(home, arg);
          io.out(`Deleted ${arg}`);
          return 0;
        }

        io.err("error: use `refs list`, `refs add <url|file>` or `refs rm <id>`");
        return 2;
      }

      case "activity": {
        const [sub] = rest;
        const source = values.source;
        const limit = values.limit === undefined ? 50 : Number(values.limit);
        if ((sub !== undefined && sub !== "refresh") || (source !== undefined && source !== "ci" && source !== "factory") || !Number.isInteger(limit) || limit < 1 || limit > 500) {
          io.err("error: use `activity [--project NAME] [--source ci|factory] [--limit 1-500]` or `activity refresh`");
          return 2;
        }
        const home = await FactoryHome.open(homeDir);
        const service = new ActivityService({ home, github: new GithubClient({ env }) });
        if (sub === "refresh") {
          await service.refresh({ project: values.project, force: true });
          io.out("Asked GitHub for the latest runs");
        }
        // A short-lived process cannot wait for a background fetch, so it asks first when the cache is missing or old.
        let overview = await service.overview({ project: values.project, source, limit });
        if (sub !== "refresh" && source !== "factory" && overview.projects.some((p) => p.ci.state === "never" || p.ci.state === "stale")) {
          await service.refresh({ project: values.project });
          overview = await service.overview({ project: values.project, source, limit });
        }
        for (const p of overview.projects) {
          const when = p.ci.fetched_at ? ` (read ${p.ci.fetched_at.slice(0, 16).replace("T", " ")} UTC)` : "";
          io.out(`${p.name.padEnd(18)} ${(p.repo ?? "not on github.com").padEnd(28)} ${p.ci.state}${when}${p.ci.message ? ` - ${p.ci.message}` : ""}`);
        }
        io.out("");
        if (overview.events.length === 0) io.out("Nothing yet.");
        for (const e of overview.events) {
          io.out(`${e.ts.slice(0, 16).replace("T", " ")}  ${e.source.padEnd(7)} ${e.project.padEnd(18)} ${e.title}${e.detail ? `  ${e.detail}` : ""}`);
        }
        return 0;
      }

      case "claude": {
        const [sub, id] = rest;
        const home = await FactoryHome.open(homeDir);
        const ctx = { home, configDir: claudeConfigDir(env) };

        if (sub === "status") {
          const o = await accountOverview(ctx, new ClaudeLoginReader({ env }), env);
          io.out(o.login.subscription ? `Signed in to the claude.ai subscription${o.login.plan ? ` (${o.login.plan})` : ""}` : (o.login.problem ?? "Not signed in to the claude.ai subscription"));
          if (o.api_env.length > 0) {
            io.out(
              o.api_env_removed
                ? `${o.api_env.join(", ")} is set here. Workers and the gate are started without it, so they use the subscription`
                : `${o.api_env.join(", ")} is set here and is kept, so workers and the gate may bill an API account`,
            );
          }
          io.out(`Claude folder: ${o.config_dir}`);
          for (const r of o.inventory.rows) {
            const where = r.source === "factory" ? (r.state ?? "") : r.source;
            io.out(`  ${r.id.padEnd(28)} ${where.padEnd(12)} ${r.problems.length > 0 ? `not carried: ${r.problems.join(", ")}` : (r.note ?? "")}`.trimEnd());
          }
          if (o.inventory.rows.length === 0) io.out("  No CLAUDE.md, agents or commands in the account yet");
          for (const n of o.inventory.notes) io.out(`  note: ${n}`);
          const installed = o.plugins.here.filter((p) => p.installed).length;
          io.out(`Plugins: ${installed} installed here, ${o.plugins.recorded.length} recorded${o.plugins.missing_here.length > 0 ? `, ${o.plugins.missing_here.length} recorded but not installed here` : ""}`);
          for (const f of o.settings.filter((x) => x.present)) {
            io.out(f.error ? `${f.file} ${f.error}` : `${f.file}: ${f.entries.filter((e) => !e.path.includes(".")).length} settings (values are never shown)`);
            for (const flag of f.flags) io.out(`  warning: ${flag}`);
          }
          return o.login.logged_in ? 0 : 1;
        }

        if (sub === "plugins") {
          if (id !== "record") {
            io.err("error: use `claude plugins record`");
            return 2;
          }
          const plugins = await recordPlugins(ctx);
          io.out(`Recorded ${plugins.length} plugin${plugins.length === 1 ? "" : "s"} by name and version`);
          return 0;
        }

        if ((sub === "adopt" || sub === "pull" || sub === "install" || sub === "uninstall") && id) {
          if (sub === "adopt") {
            await adoptAccountItem(ctx, id);
            io.out(`Adopted ${id} into the factory`);
          } else if (sub === "pull") {
            const res = await pullAccountItem(ctx, id, { overwrite: values.overwrite });
            io.out(res.pulled ? `Pulled ${id} from the account into the factory` : `${id} already matches the account`);
            if (res.backup) io.out(`The factory's previous copy was kept at ${res.backup}`);
          } else if (sub === "install") {
            const res = await installAccountItem(ctx, id, { overwrite: values.overwrite });
            io.out(res.written ? `Installed ${id} into the account` : `${id} is already up to date`);
            if (res.backup) io.out(`The replaced file was kept at ${res.backup}`);
          } else {
            const res = await uninstallAccountItem(ctx, id, { force: values.force });
            io.out(res.removed ? `Removed ${id} from the account` : `${id} was not in the account`);
            if (res.backup) io.out(`A copy of the edited file was kept at ${res.backup}`);
          }
          return 0;
        }

        io.err("error: use `claude status`, `claude adopt|pull|install|uninstall <id>` or `claude plugins record`");
        return 2;
      }

      case "gate": {
        const [sub, action] = rest;
        if (sub !== "daemon" || (action !== "start" && action !== "stop" && action !== "status")) {
          io.err("error: use `gate daemon start`, `gate daemon stop` or `gate daemon status`");
          return 2;
        }
        const home = await FactoryHome.open(homeDir);
        const { daemon } = createGate(home, { env, skillsDir: defaultGlobalSkillsDir() });
        if (action === "status") {
          const up = await daemon.running();
          io.out(up ? "The no-mistakes daemon is running" : "The no-mistakes daemon is not running");
          return up ? 0 : 1;
        }
        if (action === "start") {
          await daemon.ensure();
          io.out(`The no-mistakes daemon is running. Its log is ${daemon.logFile}`);
          return 0;
        }
        const res = await daemon.stop(values.force);
        if (res.stopped) {
          io.out(res.message || "The no-mistakes daemon was stopped");
          return 0;
        }
        io.err(`error: ${res.message || "the daemon did not stop"}`);
        if (!values.force) io.err("It refuses while runs are active. Use --force to stop it anyway, which ends those runs.");
        return 1;
      }

      case "items": {
        const [sub] = rest;
        if (sub !== "list") {
          io.err("error: use `items list`");
          return 2;
        }
        const home = await FactoryHome.open(homeDir);
        const config = await readStagesConfig(home);
        const items = await listItems(home, values.project);
        if (items.length === 0) io.out("No items yet. Create one in the web UI.");
        for (const item of items) {
          const state = foldEvents(config, await readStageEvents(home, item));
          const here = state.current ? `${state.current}: ${state.stages[state.current].status}` : "done";
          io.out(`${item.id}  ${item.project.padEnd(16)} ${here.padEnd(26)} ${item.title}`);
        }
        return 0;
      }

      default:
        io.err(`error: unknown command: ${command}`);
        io.err(USAGE);
        return 2;
    }
  } catch (err) {
    if (err instanceof ExportBlockedError) {
      io.err(`error: ${err.message}`);
      io.err("Remove the secret, or re-run with --allow-secrets if you are sure.");
      return 1;
    }
    if (err instanceof FactoryError) {
      io.err(`error: ${err.message}`);
      return 1;
    }
    throw err;
  }
}
