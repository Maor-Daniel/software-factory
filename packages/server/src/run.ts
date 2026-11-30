import path from "node:path";
import {
  ActivityService,
  type FactoryHome,
  FirstmateRunner,
  FleetLedgerTail,
  GateService,
  GithubClient,
  MissionSupervisor,
  PipelineService,
  ProjectGateSetup,
  createGate,
  defaultGlobalSkillsDir,
  firstmateHome,
} from "@factory/core";
import { serve } from "@hono/node-server";
import { loadOrCreateToken } from "./auth";
import { createApp } from "./app";
import { EventHub } from "./events";
import { Redeployer, findCheckoutRoot } from "./redeploy";
import { spawnRelauncher } from "./relaunch";

export interface RunningServer {
  /** Where the UI is, with the API token in the fragment (fragments are never sent to a server). */
  url: string;
  port: number;
  token: string;
  hub: EventHub;
  close(): Promise<void>;
}

export interface StartOptions {
  home: FactoryHome;
  /** 0 picks a free port. */
  port: number;
  webRoot?: string;
  /** Override the global skill folder (default: ~/.claude/skills). */
  globalSkillsDir?: string;
  /** Reported by /api/health and the settings screen. */
  version?: string;
  /** Follow firstmate in the background (ledger, reconcile, watcher). On by default, and tests turn it off. */
  supervise?: boolean;
  /** The checkout the server runs from, for Redeploy. Found from this file's place by default, and not a checkout when installed as a package. */
  checkoutRoot?: string;
  /** How a redeploy ends this server. By default it signals itself, which takes the same road as Ctrl+C. */
  stop?: () => void;
}

/** Start the factory server. It binds to 127.0.0.1 only, and there is deliberately no option to change that. */
export async function startServer(opts: StartOptions): Promise<RunningServer> {
  const token = await loadOrCreateToken(opts.home);
  const allowedHosts: string[] = [];
  const hub = new EventHub();
  const globalSkillsDir = opts.globalSkillsDir ?? defaultGlobalSkillsDir();
  // The gate: one no-mistakes home and daemon of the factory's own, started before the first gated build (see nomistakes/daemon.ts).
  const { client: noMistakes, setup: gateSetup } = createGate(opts.home, { skillsDir: globalSkillsDir });
  const runner = new FirstmateRunner({ home: opts.home, gate: gateSetup });
  const pipeline = new PipelineService({
    home: opts.home,
    runner,
    globalSkillsDir,
    publish: (e) => hub.publish({ type: e.type, data: e.data }),
  });

  const gate = new GateService({ home: opts.home, client: noMistakes, pipeline, runner });
  // The same client, daemon and runner as the builds use, so a gate set up by hand and one set up by a build are the same thing.
  const projectGate = new ProjectGateSetup({ home: opts.home, clones: runner, setup: gateSetup, client: noMistakes });
  const activity = new ActivityService({ home: opts.home, github: new GithubClient(), publish: (e) => hub.publish({ type: e.type, data: e.data }) });

  // Whether firstmate has any task in flight, so the watcher is only armed when there is something to watch.
  let active = false;
  const supervisor = new MissionSupervisor({
    tail: new FleetLedgerTail(
      path.join(firstmateHome(opts.home), "state", "fleet-ledger.jsonl"),
      opts.home.resolve(".local", "fm-ledger-offset.json"),
    ),
    onRecords: async (records) => {
      active = true;
      await pipeline.handleRecords(records);
    },
    onReconcile: async () => {
      active = (await pipeline.reconcile()).tasks > 0;
      // While a worker's checkout exists, note which no-mistakes run it is in, so the gate stays readable after teardown.
      await gate.discoverAll();
    },
    watcher: { script: runner.scripts.script("fm-watch-arm.sh"), env: runner.scripts.env },
    shouldWatch: () => active,
  });
  if (opts.supervise !== false) supervisor.start();

  // Whatever the app runs in the background must end with the server: a worker must not go on, unseen, after Ctrl+C.
  const closers: (() => void)[] = [];
  // Redeploy: the pieces that bring this checkout up to date and start the same command again once this server is gone.
  let boundPort = opts.port;
  const redeployer = new Redeployer({
    root: opts.checkoutRoot ?? findCheckoutRoot(import.meta.url),
    publish: (job) => hub.publish({ type: "system.redeploy", data: job }),
    relaunch: spawnRelauncher,
    spec: () => ({
      command: process.execPath,
      args: [...process.execArgv, ...process.argv.slice(1)],
      cwd: process.cwd(),
      env: process.env,
      pid: process.pid,
      port: boundPort,
      logDir: opts.home.resolve(".local", "logs"),
    }),
    stop:
      opts.stop ??
      (() => {
        process.kill(process.pid, "SIGTERM");
        // If something keeps the process from ending on its own, the replacement must not wait for it forever.
        setTimeout(() => process.exit(0), 10_000).unref();
      }),
  });
  await redeployer.init();

  const app = createApp({
    redeployer,
    onClose: (stop) => closers.push(stop),
    home: opts.home,
    token,
    allowedHosts,
    hub,
    webRoot: opts.webRoot,
    version: opts.version,
    globalSkillsDir,
    runner,
    pipeline,
    gate,
    gateSetup: projectGate,
    activity,
    supervisorStatus: () => supervisor.status(),
  });

  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const s = serve({ fetch: app.fetch, port: opts.port, hostname: "127.0.0.1" }, (info) => {
      for (const name of ["127.0.0.1", "localhost", "[::1]"]) allowedHosts.push(`${name}:${info.port}`);
      resolve(s);
    });
    s.once("error", reject);
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : opts.port;
  boundPort = port;
  return {
    url: `http://127.0.0.1:${port}/#token=${token}`,
    port,
    token,
    hub,
    close: () =>
      new Promise<void>((resolve) => {
        supervisor.stop();
        for (const stop of closers) stop();
        server.close(() => resolve());
        // Open SSE streams would keep close() waiting forever.
        (server as { closeAllConnections?: () => void }).closeAllConnections?.();
      }),
  };
}
