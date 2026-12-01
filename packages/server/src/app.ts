import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  type AccountContext,
  ActivityService,
  ChangesService,
  ClaudeLoginReader,
  ChatService,
  FactoryChatService,
  InterviewService,
  WorkerService,
  DecisionSchema,
  type CloneFn,
  type DetectOptions,
  type ErrorCode,
  FactoryError,
  type FirstMateService,
  type FactoryHome,
  FIRSTMATE_PINNED,
  FIRSTMATE_REPO,
  type FirstmateInstallResult,
  FirstmateRunner,
  GLOBAL_SCOPE,
  GateService,
  GitActions,
  MAX_IDEA_CHARS,
  createNewProject,
  type GitActionsApi,
  type GateProjectSetup,
  GithubClient,
  PROJECT_NAME,
  MAX_MESSAGES,
  type MissionRunner,
  NoMistakesClient,
  Organizer,
  type OrganizerApi,
  type PipelineEvent,
  PipelineService,
  DreamerService,
  FeaturesService,
  ProgramService,
  PresentationService,
  ProjectGateSetup,
  STAGE_IDS,
  SkillScopeSchema,
  type SkillScope,
  type FixAnswer,
  type FixInput,
  type ReviewInput,
  type SecurityReview,
  type SkillGenerator,
  type SkillsContext,
  type SupervisorStatus,
  accountOverview,
  adoptAccountItem,
  adoptSkill,
  assertSkillProject,
  checkGateReadiness,
  claudeConfigDir,
  createGate,
  createAccountItem,
  createSkill,
  defaultGlobalSkillsDir,
  deleteAccountItem,
  deleteSkillFile,
  discoverGithubSkills,
  generateSkillTurn,
  fixAccountItemSecurity,
  fixSkillSecurity,
  getAccountItemSecurity,
  getSkillSecurity,
  reviewAllAgentsSecurity,
  reviewAllSkillsSecurity,
  reviewAccountItemSecurity,
  reviewSkillSecurity,
  firstmateRoot,
  deleteSkill,
  getAccountItemDetail,
  getLocalPaths,
  getSkillDetail,
  importGithubSkills,
  importSkillFolder,
  parseGithubSource,
  readSkillFile,
  installAccountItem,
  installFirstmate,
  installSkill,
  inventory,
  listFolders,
  listProjects,
  listUnmappedProjects,
  planInstall,
  projectCloneDir,
  pullAccountItem,
  readSettings,
  recordPlugins,
  registerProject,
  runDoctor,
  saveAccountItem,
  saveSkillMd,
  uninstallAccountItem,
  uninstallSkill,
  updateMissionsSettings,
  writeSkillFile,
} from "@factory/core";
import { Hono } from "hono";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { ZodError, z } from "zod";
import { EventHub } from "./events";
import { bearerAuth, hostOriginGuard } from "./guard";
import { jsonBodyLimit, securityHeaders } from "./headers";
import { registerChatRoutes as registerFactoryChatRoutes } from "./chat";
import { registerFileRoutes, type OpenMode } from "./files";
import { registerDreamerRoutes } from "./dreamer";
import { registerPresentationRoutes } from "./presentations";
import { registerReferenceRoutes } from "./references";
import type { Redeployer } from "./redeploy";
import { registerSystemRoutes } from "./system";
import { registerChatRoutes } from "./chats";
import { registerInterviewRoutes } from "./interviews";
import { registerFeatureRoutes } from "./features";
import { registerProgramRoutes } from "./programs";
import { registerWorkerRoutes } from "./workers";
import { registerWorkspaceRoutes } from "./workspace";
import { serveWeb } from "./static";

export interface AppOptions {
  home: FactoryHome;
  token: string;
  /** Host header values that are ours, e.g. "127.0.0.1:4400". Read per request. */
  allowedHosts: string[];
  hub?: EventHub;
  /** Directory with the built web UI. Omit to serve the API only. */
  webRoot?: string;
  /** The agent's global skill folder. Defaults to ~/.claude/skills (or $CLAUDE_CONFIG_DIR/skills). */
  globalSkillsDir?: string;
  /** Runs missions. Defaults to firstmate driven headless from FACTORY_HOME. */
  runner?: MissionRunner;
  pipeline?: PipelineService;
  /** Reads the review gate and sends decisions to the worker. Defaults to one that uses the no-mistakes on the PATH. */
  gate?: GateService;
  /** Sets a project's gate up on request, in the factory's own clone. Defaults to one that uses the no-mistakes on the PATH. */
  gateSetup?: GateProjectSetup;
  /** The git and GitHub steps a person can ask for from the screen. Defaults to ones that use the git and gh on the PATH. */
  gitActions?: GitActionsApi;
  /** Sorts a folder's files into sub-folders, and undoes it. */
  organizer?: OrganizerApi;
  /** Takes a screenshot of a web address for a reference. Defaults to the Chrome on this machine. */
  captureScreenshot?: (url: string) => Promise<Buffer>;
  /** The merged timeline of GitHub Actions runs and factory events. Defaults to one that uses the gh on the PATH. */
  activity?: ActivityService;
  /** The pull requests of each project and why they were made. Defaults to one that uses the gh on the PATH. */
  changes?: ChangesService;
  /** The Claude account the factory carries files from. Defaults to this machine's own (CLAUDE_CONFIG_DIR, else ~/.claude). */
  claude?: { configDir: string; login: ClaudeLoginReader };
  /** Answers chat messages through Claude Code. Defaults to the claude on the PATH. Tests point it at a stand-in. */
  chat?: FactoryChatService;
  /** The presentation worker. Defaults to one that runs on the same chat service. */
  presentations?: PresentationService;
  /** Called with whatever must be ended when the server shuts down, such as the turns that run in the background. */
  onClose?: (stop: () => void) => void;
  /** Set to false to leave processes an earlier server left behind alone. Tests that share a folder with a live server use it. */
  sweepOrphans?: boolean;
  /** Shows or opens a workspace file with the system. Tests replace it, so that no window opens. */
  openFile?: (mode: OpenMode, abs: string) => Promise<void>;
  /** Dreamer, which shapes ideas and can bring one to the pipeline. Defaults to one on the same chat service and pipeline. */
  dreamer?: DreamerService;
  /** Reports the state of the background loop that follows firstmate. */
  supervisorStatus?: () => SupervisorStatus | null;
  /** The first mate: whether it is on, what the person has told it, and what the workers are waiting on. Not there when the runner is not firstmate. */
  firstMate?: FirstMateService;
  /** Runs workers in workspace entries. Defaults to Claude Code on this machine. Tests give one with a stand-in program. */
  workers?: WorkerService;
  /** Chats in workspace entries. Defaults to Claude Code on this machine. Tests give one with a stand-in program. */
  chats?: ChatService;
  /** Plans a presentation with the person, a few questions at a time. Defaults to Claude Code on this machine. Tests give one with a stand-in. */
  interviews?: InterviewService;
  /** Big changes broken into connected chunks, each launched as an ordinary item. Defaults to Claude Code on this machine for planning. */
  programs?: ProgramService;
  /** The feature critiquer. Tests give one with stand-in commands. */
  features?: FeaturesService;
  version?: string;
  /** Redeploys the checkout the server runs from. Only a server started from a checkout has one. */
  redeployer?: Redeployer;
  /** Where to look for the outside tools whose versions are pinned. Tests point it at stand-ins. */
  tools?: DetectOptions;
  /** Where the export download is made. The system's temporary folder unless a test gives its own, so that tests do not count each other's folders. */
  downloadDir?: string;
  /** Puts a GitHub repository's files in a folder, for importing skills. Defaults to a shallow git clone. Tests replace it, so none of them touches the network. */
  cloneSkills?: CloneFn;
  /** Drafts a skill from a conversation. Defaults to the Claude Code on this machine. Tests replace it, so none of them calls a model. */
  generateSkill?: SkillGenerator;
  /** Reviews a skill or an agent file for security. Defaults to the local Claude Code CLI. Tests replace it, so none of them calls a model. */
  reviewSecurity?: (input: ReviewInput) => Promise<SecurityReview>;
  /** Rewrites files to fix security findings. Defaults to the local Claude Code CLI. Tests replace it, so none of them calls a model. */
  fixSecurity?: (input: FixInput) => Promise<FixAnswer>;
  /** Fetches firstmate into the factory. Defaults to cloning it from GitHub. Tests replace it, so none of them touches the network. */
  installFirstmate?: () => Promise<FirstmateInstallResult>;
}

const STATUS: Partial<Record<ErrorCode, 403 | 404 | 409 | 502 | 503 | 504>> = {
  "folder-not-found": 404,
  "folder-unreadable": 403,
  "git-refused": 409,
  "organize-refused": 409,
  "organize-failed": 502,
  "git-failed": 502,
  "skill-not-found": 404,
  "item-not-found": 404,
  "pull-not-found": 404,
  "home-missing": 404,
  "export-blocked": 409,
  "reference-not-found": 404,
  "reference-conflict": 409,
  "reference-unavailable": 503,
  "workspace-not-found": 404,
  "workspace-conflict": 409,
  "worker-not-found": 404,
  "worker-conflict": 409,
  "worker-unavailable": 503,
  "chat-not-found": 404,
  "chat-conflict": 409,
  "chat-unavailable": 503,
  "interview-not-found": 404,
  "interview-conflict": 409,
  "interview-unavailable": 503,
  "program-not-found": 404,
  "program-invalid": 409,
  "program-conflict": 409,
  "program-unavailable": 503,
  "features-not-found": 404,
  "features-invalid": 409,
  "features-conflict": 409,
  "features-unavailable": 503,
  "chat-busy": 409,
  "presentation-not-found": 404,
  "presentation-blocked": 409,
  "presentation-skill-missing": 503,
  "presentation-failed": 502,
  "dream-not-found": 404,
  "dream-blocked": 409,
  "chat-blocked": 409,
  "file-not-found": 404,
  "file-blocked": 403,
  "file-conflict": 409,
  "chat-failed": 502,
  "account-not-found": 404,
  "account-exists": 409,
  "account-conflict": 409,
  "account-blocked": 409,
  "skill-conflict": 409,
  "skill-unavailable": 502,
  "skill-exists": 409,
  "pipeline-invalid": 409,
  "missions-not-confirmed": 409,
  "mission-deferred": 409,
  "missions-unavailable": 503,
  "gate-unavailable": 503,
  "mission-failed": 502,
  "mission-timeout": 504,
  "gate-failed": 502,
};

const FirstMateMessageBody = z.object({ text: z.string().min(1).max(2000) }).strict();
const FirstMateEnableBody = z.object({ acknowledge: z.literal(true) }).strict();
const SaveBody = z.object({ content: z.string() }).strict();
const InstallBody = z.object({ overwrite: z.boolean().optional() }).strict();
const UninstallBody = z.object({ force: z.boolean().optional() }).strict();

const Stage = z.enum(STAGE_IDS);
const NewItemBody = z
  .object({
    project: z.string(),
    title: z.string(),
    idea: z.string(),
    references: z.array(z.string()).max(50).optional(),
    skills: z.array(z.string()).max(50).optional(),
  })
  .strict();
const ApproveBody = z.object({ stage: Stage }).strict();
const RejectBody = z.object({ stage: Stage, reason: z.string().max(500).optional() }).strict();
const ReopenBody = z.object({ stage: Stage }).strict();
const SteerBody = z.object({ text: z.string().min(1).max(4000), answers_gate: z.boolean().optional(), answers_ask: z.boolean().optional() }).strict();
const ContinueBody = z.object({ text: z.string().trim().min(1).max(4000) }).strict();
const ControlBody = z.object({ action: z.enum(["interrupt", "exit", "relaunch"]) }).strict();
const ScreenAnswerBody = z.object({ dialog: z.string().min(1).max(64), option: z.string().min(1).max(300) }).strict();
const ActivityQuery = z.object({
  project: z.string().min(1).max(100).optional(),
  source: z.enum(["all", "ci", "factory"]).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const ChangesQuery = z.object({
  project: z.string().min(1).max(100).optional(),
  state: z.enum(["all", "active", "merged", "open", "closed"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
const ChangeParams = z.object({ project: z.string().regex(PROJECT_NAME), number: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER) });
const ActivityRefreshBody = z.object({ project: z.string().min(1).max(100).optional() }).strict();
const AccountIdBody = z.object({ id: z.string().min(1).max(300) }).strict();
const AccountOverwriteBody = z.object({ id: z.string().min(1).max(300), overwrite: z.boolean().optional() }).strict();
const AccountForceBody = z.object({ id: z.string().min(1).max(300), force: z.boolean().optional() }).strict();
const NewAccountItemBody = z
  .object({ kind: z.enum(["claude-md", "agent", "command"]), name: z.string().max(400), description: z.string().max(2000).optional(), body: z.string().max(300_000) })
  .strict();
const AccountSaveBody = z.object({ id: z.string().min(1).max(300), content: z.string() }).strict();
const SkillFileBody = z.object({ path: z.string().min(1).max(300), content: z.string() }).strict();
const NewSkillBody = z.object({ scope: SkillScopeSchema, name: z.string().max(100), description: z.string().max(2000), body: z.string().max(300_000) }).strict();
const GenerateSkillBody = z
  .object({
    scope: SkillScopeSchema,
    messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(20_000) }).strict()).min(1).max(MAX_MESSAGES),
    draft: z.object({ name: z.string().max(100), description: z.string().max(2000), body: z.string().max(300_000) }).strict().nullish(),
  })
  .strict();
const ImportFolderBody = z.object({ scope: SkillScopeSchema, path: z.string().min(1).max(4096) }).strict();
const GithubDiscoverBody = z.object({ scope: SkillScopeSchema, source: z.string().min(1).max(300) }).strict();
const GithubImportBody = z.object({ scope: SkillScopeSchema, source: z.string().min(1).max(300), names: z.array(z.string().max(100)).min(1).max(100) }).strict();
const NewProjectBody = z.object({ path: z.string().min(1).max(4096), name: z.string().max(100).optional() }).strict();
const StartProjectBody = z
  .object({
    name: z.string().min(1).max(100),
    parent: z.string().min(1).max(4096),
    owner: z.string().min(1).max(100),
    idea: z.string().max(MAX_IDEA_CHARS).optional(),
    acknowledge: z.literal(true),
  })
  .strict();
const FoldersQuery = z.object({ path: z.string().max(4096).optional(), hidden: z.enum(["0", "1"]).optional() }).strict();
const GateSetupBody = z.object({ acknowledge: z.literal(true) }).strict();
const GitInitBody = z.object({ path: z.string().min(1).max(4096), acknowledge: z.literal(true) }).strict();
const CreateRepoBody = z
  .object({ path: z.string().min(1).max(4096), owner: z.string().min(1).max(100), name: z.string().min(1).max(200), acknowledge: z.literal(true) })
  .strict();
const PushBody = z.object({ acknowledge: z.literal(true) }).strict();
const IdentityBody = z.object({ name: z.string().max(300), email: z.string().max(400), acknowledge: z.literal(true) }).strict();
const OrganizeBody = z
  .object({ path: z.string().min(1).max(4096), fingerprint: z.string().max(100).optional(), acknowledge: z.literal(true) })
  .strict();
const OrganizeUndoBody = z.object({ path: z.string().min(1).max(4096), id: z.string().min(1).max(100).optional(), acknowledge: z.literal(true) }).strict();
const AcknowledgeBody = z.object({ acknowledge: z.literal(true) }).strict();
const PathQuery = z.object({ path: z.string().min(1).max(4096) }).strict();
const SetupMissionsBody = z.object({ acknowledge: z.literal(true) }).strict();
const ConfirmBody = z.object({ acknowledge: z.literal(true), permission_mode: z.enum(["auto", "skip-permissions"]).optional() }).strict();

/** A folder as typed into a form: a full path, or one that starts with ~. Anything else would be read against wherever the server was started. */
export function localPath(text: string, what: string, home: string = homedir()): string {
  const t = text.trim();
  if (t === "~") return home;
  if (t.startsWith("~/")) return path.join(home, t.slice(2));
  if (!path.isAbsolute(t)) throw new FactoryError("project-invalid", `Give the full path of the ${what}, starting with / or ~`);
  return t;
}

export const checkoutPath = (text: string, home?: string): string => localPath(text, "checkout", home);

async function body<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.text();
  return schema.parse(raw.trim() === "" ? {} : JSON.parse(raw));
}

export function createApp(opts: AppOptions): Hono {
  const { home } = opts;
  const hub = opts.hub ?? new EventHub();
  const ctx: SkillsContext = { home, globalDir: opts.globalSkillsDir ?? defaultGlobalSkillsDir() };
  const runner = opts.runner ?? new FirstmateRunner({ home });
  // Made after the pipeline it launches items through. The pipeline tells it when a slot frees up.
  let programs: ProgramService | undefined;
  const pipeline =
    opts.pipeline ??
    new PipelineService({
      home,
      runner,
      globalSkillsDir: ctx.globalDir,
      publish: (e: PipelineEvent) => {
        hub.publish({ type: e.type, data: e.data });
        // A worker that finished frees a slot, so the next queued chunk of a program can start.
        if (e.type === "item.updated") void programs?.tick().catch(() => undefined);
      },
    });
  const activity = opts.activity ?? new ActivityService({ home, github: new GithubClient(), publish: (e) => hub.publish({ type: e.type, data: e.data }) });
  const changes = opts.changes ?? new ChangesService({ home, github: new GithubClient(), publish: (e) => hub.publish({ type: e.type, data: e.data }) });
  const claude = opts.claude ?? { configDir: claudeConfigDir(), login: new ClaudeLoginReader() };
  const account: AccountContext = { home, configDir: claude.configDir };
  const gate = opts.gate ?? new GateService({ home, client: new NoMistakesClient({ home }), pipeline, runner, github: new GithubClient() });
  const gitActions = opts.gitActions ?? new GitActions();
  const organizer = opts.organizer ?? new Organizer();
  const gateSetup =
    opts.gateSetup ??
    (() => {
      const { client, setup } = createGate(home, { skillsDir: ctx.globalDir });
      const clones = {
        prepareClone: (project: Parameters<NonNullable<MissionRunner["prepareClone"]>>[0]) => {
          if (!runner.prepareClone) throw new FactoryError("missions-unavailable", "This runner has no clone of the project to set the gate up in");
          return runner.prepareClone(project);
        },
      };
      return new ProjectGateSetup({ home, clones, setup, client });
    })();
  const workers =
    opts.workers ??
    new WorkerService({ home, account, globalSkillsDir: ctx.globalDir, login: claude.login, publish: (e) => hub.publish({ type: e.type, data: e.data }) });
  const chats = opts.chats ?? new ChatService({ home, publish: (e) => hub.publish({ type: e.type, data: e.data }) });
  const interviews =
    opts.interviews ??
    new InterviewService({ home, account, globalSkillsDir: ctx.globalDir, workers, publish: (e) => hub.publish({ type: e.type, data: e.data }) });
  const programService = (programs = opts.programs ?? new ProgramService({ home, pipeline, publish: (e) => hub.publish({ type: e.type, data: e.data }) }));
  const featuresService = opts.features ?? new FeaturesService({ home, pipeline, globalSkillsDir: ctx.globalDir, publish: (e) => hub.publish({ type: e.type, data: e.data }) });
  const app = new Hono();

  app.use("*", securityHeaders());
  app.use("*", hostOriginGuard(() => opts.allowedHosts));
  app.use("/api/*", bearerAuth(opts.token));
  app.use("/api/*", jsonBodyLimit((method, path) => path === "/api/references/upload" || (method === "POST" && /^\/api\/workspace\/[^/]+\/files$/.test(path))));

  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      version: opts.version ?? "0.0.0",
      // Changes with every start, so a page can tell that the server it asked to restart is the new one.
      boot_id: opts.redeployer?.bootId ?? null,
      factory_id: home.manifest.id,
      schema_version: home.manifest.schema_version,
    }),
  );

  app.get("/api/doctor", async (c) => c.json(await runDoctor(home)));

  app.get("/api/projects", async (c) =>
    c.json({
      projects: await listProjects(home),
      unmapped: await listUnmappedProjects(home),
      checkouts: await getLocalPaths(home),
    }),
  );

  // Read-only checks of whether a project can go through the no-mistakes gate. They look at the factory's own clone when it exists,
  // because that is where the gate is set up, and at the user's checkout before that. This talks to the remote, so it is on demand.
  // Register a git checkout from the UI, the same as `factory project add`. It reads the checkout's remote and default branch with git.
  app.post("/api/projects", async (c) => {
    const { path: given, name } = await body(c, NewProjectBody);
    const project = await registerProject(home, checkoutPath(given), name !== undefined && name.trim() !== "" ? { name: name.trim() } : {});
    return c.json({ project, checkout: (await getLocalPaths(home))[project.name] ?? null }, 201);
  });

  // The folders inside a folder, so a project can be picked by browsing. Names only: no file is opened and no file is listed.
  app.get("/api/folders", async (c) => {
    const query = FoldersQuery.parse(c.req.query());
    const given = query.path?.trim() ?? "";
    const listing = await listFolders(given === "" ? homedir() : localPath(given, "folder"), { showHidden: query.hidden === "1" });
    return c.json({ ...listing, home: homedir() });
  });

  app.get("/api/projects/:name/gate", async (c) => {
    const name = c.req.param("name");
    const project = (await listProjects(home)).find((p) => p.name === name);
    if (!project) throw new FactoryError("project-invalid", `Unknown project: ${name}`);
    const clone = projectCloneDir(home, name);
    if (await stat(path.join(clone, ".git")).then(() => true, () => false)) {
      return c.json(await checkGateReadiness(project, clone, { checkout: "factory-clone" }));
    }
    const checkout = (await getLocalPaths(home))[name];
    if (!checkout) throw new FactoryError("project-invalid", `${name} has no checkout on this machine`);
    return c.json(await checkGateReadiness(project, checkout, { checkout: "user-checkout" }));
  });

  // Sets the gate up in the factory's own clone of the project, when the person asks: the clone, a git identity in it, the daemon and `no-mistakes init`.
  // The person's checkout is never changed. What only they can fix, such as a missing origin, comes back as a check that still fails.
  app.post("/api/projects/:name/gate/setup", async (c) => {
    await body(c, GateSetupBody);
    const name = c.req.param("name");
    const project = (await listProjects(home)).find((p) => p.name === name);
    if (!project) throw new FactoryError("project-invalid", `Unknown project: ${name}`);
    return c.json(await gateSetup.setUp(project));
  });

  // ---- steps that turn a folder into a project ----------------------------------------------------------------------------------
  // Each one is something the person asks for after the screen has said exactly what it does, so each needs a plain `acknowledge: true`.
  // The folder is named by its path, because it may not be a project yet. Nothing here forces, deletes or reaches anywhere but the one folder and the one remote.

  // What putting a folder under git would do, without doing it: the files that would be committed and anything that looks like a secret.
  app.get("/api/git/init-preview", async (c) => {
    const { path: given } = PathQuery.parse(c.req.query());
    return c.json(await gitActions.previewInit(localPath(given, "folder")));
  });
  app.post("/api/git/init", async (c) => {
    const { path: given } = await body(c, GitInitBody);
    return c.json(await gitActions.init(localPath(given, "folder")), 201);
  });

  // Starts a project from nothing: a new folder, git, a private GitHub repository, the first push, and the project. Running it again carries on after a failure.
  app.post("/api/projects/new", async (c) => {
    const { name, parent, owner, idea } = await body(c, StartProjectBody);
    return c.json(await createNewProject(home, gitActions, { name, parent: localPath(parent, "folder"), owner, idea }), 201);
  });

  // ---- organize a folder --------------------------------------------------------------------------------------------------------
  // Sorting a folder's files into sub-folders by kind. The preview changes nothing. Moving needs the person's `acknowledge: true`, goes only to the files the preview
  // listed (the fingerprint says which list that was), never overwrites, and keeps a record in the folder that undo reads.
  app.get("/api/organize/preview", async (c) => {
    const { path: given } = PathQuery.parse(c.req.query());
    return c.json(await organizer.preview(localPath(given, "folder")));
  });
  app.post("/api/organize", async (c) => {
    const { path: given, fingerprint } = await body(c, OrganizeBody);
    return c.json(await organizer.apply(localPath(given, "folder"), { fingerprint }), 201);
  });
  app.get("/api/organize/history", async (c) => {
    const { path: given } = PathQuery.parse(c.req.query());
    return c.json({ runs: await organizer.history(localPath(given, "folder")) });
  });
  app.post("/api/organize/undo", async (c) => {
    const { path: given, id } = await body(c, OrganizeUndoBody);
    return c.json(await organizer.undo(localPath(given, "folder"), id));
  });

  // Which GitHub account and organisations a repository can be created under, and why not when it cannot be.
  app.get("/api/github/owners", async (c) => c.json(await gitActions.githubStatus()));
  app.post("/api/git/create-repo", async (c) => {
    const { path: given, owner, name } = await body(c, CreateRepoBody);
    return c.json(await gitActions.createRepo(localPath(given, "folder"), { owner, name }), 201);
  });

  // Pushes a project's default branch from its checkout to origin. The branch and the checkout are the project's own, so nothing else can be named.
  app.post("/api/projects/:name/git/push", async (c) => {
    await body(c, PushBody);
    const name = c.req.param("name");
    const project = (await listProjects(home)).find((p) => p.name === name);
    if (!project) throw new FactoryError("project-invalid", `Unknown project: ${name}`);
    const checkout = (await getLocalPaths(home))[name];
    if (!checkout) throw new FactoryError("project-invalid", `${name} has no checkout on this machine`);
    // The address the project was added with is passed along, so a push cannot go somewhere else if origin was changed since.
    return c.json(await gitActions.push(checkout, project.default_branch, project.remote));
  });

  // The person's own git name and email, and git's sign-in to GitHub. These change their global git settings.
  app.get("/api/git/identity", async (c) => c.json(await gitActions.identity()));
  app.post("/api/git/identity", async (c) => {
    const { name, email } = await body(c, IdentityBody);
    return c.json(await gitActions.setIdentity({ name, email }));
  });
  app.post("/api/git/credentials", async (c) => {
    await body(c, AcknowledgeBody);
    return c.json(await gitActions.setupCredentials());
  });

  registerReferenceRoutes(app, { home, capture: opts.captureScreenshot });
  registerWorkspaceRoutes(app, { home, workers, chats, interviews });
  registerWorkerRoutes(app, { workers });
  registerChatRoutes(app, { chats });
  registerInterviewRoutes(app, { interviews });
  registerProgramRoutes(app, { programs: programService });
  registerFeatureRoutes(app, { features: featuresService });
  const chatService = opts.chat ?? new FactoryChatService({ home, login: claude.login, skills: ctx });
  registerFactoryChatRoutes(app, { home, skills: ctx, chat: chatService });
  registerFileRoutes(app, { home, changes: chatService.approvals.changes, opener: opts.openFile });
  const presentations = opts.presentations ?? new PresentationService({ home, chat: chatService, skills: ctx });
  registerPresentationRoutes(app, { home, skills: ctx, presentations });
  const dreamer = opts.dreamer ?? new DreamerService({ home, chat: chatService, pipeline });
  registerDreamerRoutes(app, { home, dreamer });
  // Every session belongs to this server and ends with it: no process may outlive the server that was paying attention to it.
  opts.onClose?.(() => {
    presentations.stopAll();
    dreamer.stopAll();
    chatService.stopAll();
  });
  // A server that was killed hard left its processes behind. They are written down, so they can be found and ended now.
  if (opts.sweepOrphans !== false) void chatService.sweepOrphans().catch(() => undefined);

  // Everything that is generating, for the badge and the panel that lists it and stops it.
  app.get("/api/working", (c) => c.json({ working: chatService.running() }));
  app.post("/api/working/stop-all", (c) => {
    const stopped = chatService.running().length;
    chatService.stopAll();
    return c.json({ stopped });
  });
  app.post("/api/working/:id/stop", (c) => c.json({ stopped: chatService.stop(c.req.param("id")) }));

  // ---- skills ---------------------------------------------------------------
  const scopeOf = (c: Context): SkillScope => {
    const project = c.req.param("project");
    return project ? { kind: "project", project } : GLOBAL_SCOPE;
  };
  const nameOf = (c: Context): string => c.req.param("name") ?? "";

  app.get("/api/skills", async (c) => c.json(await inventory(ctx)));

  // One security review at a time, so a repeated click cannot start a pile of model runs. A browser that goes away ends the run.
  let reviewing = false;
  async function reviewOnce<T>(work: () => Promise<T>): Promise<T> {
    if (reviewing) throw new FactoryError("skill-conflict", "A security review is already running. Wait for it to finish");
    reviewing = true;
    try {
      return await work();
    } finally {
      reviewing = false;
    }
  }
  const securityDeps = async (c: Context) => ({ review: opts.reviewSecurity, model: (await readSettings(home)).skills.security_model, signal: c.req.raw.signal, fix: opts.fixSecurity });

  // Every skill in turn, one model run each. It shares the one-at-a-time lock with single reviews.
  app.post("/api/skills/security-review-all", async (c) => c.json({ results: await reviewOnce(async () => reviewAllSkillsSecurity(ctx, await securityDeps(c))) }));

  for (const base of ["/api/skills/global/:name", "/api/projects/:project/skills/:name"]) {
    app.get(base, async (c) => c.json(await getSkillDetail(ctx, scopeOf(c), nameOf(c))));

    app.put(base, async (c) => {
      const { content } = await body(c, SaveBody);
      await saveSkillMd(ctx, scopeOf(c), nameOf(c), content);
      return c.json(await getSkillDetail(ctx, scopeOf(c), nameOf(c)));
    });

    app.delete(base, async (c) => {
      await deleteSkill(ctx, scopeOf(c), nameOf(c));
      return c.json({ ok: true });
    });

    // Dry run: what installing would do. Never writes.
    app.post(`${base}/plan`, async (c) => c.json(await planInstall(ctx, scopeOf(c), nameOf(c))));

    app.post(`${base}/install`, async (c) => {
      const { overwrite } = await body(c, InstallBody);
      return c.json(await installSkill(ctx, scopeOf(c), nameOf(c), { overwrite }));
    });

    app.post(`${base}/uninstall`, async (c) => {
      const { force } = await body(c, UninstallBody);
      return c.json(await uninstallSkill(ctx, scopeOf(c), nameOf(c), { force }));
    });

    // The last security review, and whether the skill changed since. A review calls the model, one at a time.
    app.get(`${base}/security-review`, async (c) => c.json(await getSkillSecurity(ctx, scopeOf(c), nameOf(c))));
    app.post(`${base}/security-review`, async (c) =>
      c.json(await reviewOnce(async () => reviewSkillSecurity(ctx, scopeOf(c), nameOf(c), await securityDeps(c)))),
    );

    // Fixes what the last review found, in the factory's copy, and reviews again. The review must be current.
    app.post(`${base}/security-fix`, async (c) => c.json(await reviewOnce(async () => fixSkillSecurity(ctx, scopeOf(c), nameOf(c), await securityDeps(c)))));

    app.post(`${base}/adopt`, async (c) => c.json(await adoptSkill(ctx, scopeOf(c), nameOf(c))));

    // The files of a skill other than SKILL.md. Only the factory's own copy can be changed.
    app.get(`${base}/file`, async (c) => c.json(await readSkillFile(ctx, scopeOf(c), nameOf(c), c.req.query("path") ?? "")));
    app.put(`${base}/file`, async (c) => {
      const { path: rel, content } = await body(c, SkillFileBody);
      return c.json(await writeSkillFile(ctx, scopeOf(c), nameOf(c), rel, content));
    });
    app.delete(`${base}/file`, async (c) => {
      await deleteSkillFile(ctx, scopeOf(c), nameOf(c), c.req.query("path") ?? "");
      return c.json({ ok: true });
    });
  }

  // New skills: written from scratch, copied from a folder on this machine, or taken from a public GitHub repository.
  // None of them installs anything. They put the skill in the factory, and installing it is its own step.
  app.post("/api/skills", async (c) => {
    const { scope, name, description, body: text } = await body(c, NewSkillBody);
    return c.json(await createSkill(ctx, scope, { name, description, body: text }), 201);
  });
  // One draft at a time, so a stuck or repeated click cannot start a pile of model runs. The browser sends the whole conversation each turn,
  // and a browser that goes away (the dialog was closed) ends the run.
  let drafting = false;
  app.post("/api/skills/generate", async (c) => {
    const { scope, messages, draft } = await body(c, GenerateSkillBody);
    await assertSkillProject(ctx, scope);
    if (drafting) throw new FactoryError("skill-conflict", "A skill is already being drafted. Wait for it to finish, or stop it");
    drafting = true;
    try {
      const generate: SkillGenerator =
        opts.generateSkill ?? (async (s, input, signal) => generateSkillTurn(ctx, s, input, { model: (await readSettings(home)).skills.generator_model, signal }));
      return c.json(await generate(scope, { messages, draft: draft ?? null }, c.req.raw.signal));
    } finally {
      drafting = false;
    }
  });
  app.post("/api/skills/import-folder", async (c) => {
    const { scope, path: given } = await body(c, ImportFolderBody);
    return c.json(await importSkillFolder(ctx, scope, localPath(given, "skill folder")), 201);
  });
  app.post("/api/skills/github/discover", async (c) => {
    const { scope, source } = await body(c, GithubDiscoverBody);
    return c.json({ source: parseGithubSource(source), found: await discoverGithubSkills(ctx, scope, parseGithubSource(source), opts.cloneSkills) });
  });
  app.post("/api/skills/github/import", async (c) => {
    const { scope, source, names } = await body(c, GithubImportBody);
    return c.json(await importGithubSkills(ctx, scope, parseGithubSource(source), names, opts.cloneSkills));
  });

  // Server-Sent Events. EventSource cannot send an Authorization header, so the UI reads this with
  // fetch() and a streaming body instead.
  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      const unsubscribe = hub.subscribe((event) => {
        void stream.writeSSE({ event: event.type, data: JSON.stringify(event.data ?? null) });
      });
      stream.onAbort(unsubscribe);
      await stream.writeSSE({ event: "ready", data: "{}" });
      while (!stream.aborted) {
        await stream.sleep(15_000);
        if (!stream.aborted) await stream.writeSSE({ event: "ping", data: "{}" });
      }
    }),
  );

  // ---- pipeline -------------------------------------------------------------
  app.get("/api/items", async (c) => c.json({ items: await pipeline.list(c.req.query("project") || undefined) }));

  app.post("/api/items", async (c) => c.json(await pipeline.create(await body(c, NewItemBody)), 201));

  app.get("/api/items/:id", async (c) => c.json(await pipeline.get(c.req.param("id"))));

  // Stops the item's workers and sets its folder aside. A PR already on GitHub is left alone.
  app.delete("/api/items/:id", async (c) => {
    await pipeline.remove(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/items/:id/start", async (c) => c.json(await pipeline.start(c.req.param("id"))));

  // Stops the plan scout and starts a new one from the idea. What the old one wrote is set aside, not shown again.
  app.post("/api/items/:id/plan/restart", async (c) => c.json(await pipeline.restartPlan(c.req.param("id"))));
  // Starts a worker again whose terminal is gone (the Mac was restarted). A build worker's changes are saved first. A gate worker is refused.
  app.post("/api/items/:id/worker/restart", async (c) => c.json(await pipeline.restartWorker(c.req.param("id"))));

  app.post("/api/items/:id/approve", async (c) => {
    const { stage } = await body(c, ApproveBody);
    return c.json(await pipeline.approve(c.req.param("id"), stage));
  });

  app.post("/api/items/:id/reject", async (c) => {
    const { stage, reason } = await body(c, RejectBody);
    return c.json(await pipeline.reject(c.req.param("id"), stage, reason));
  });

  app.post("/api/items/:id/reopen", async (c) => {
    const { stage } = await body(c, ReopenBody);
    return c.json(await pipeline.reopen(c.req.param("id"), stage));
  });

  app.post("/api/items/:id/steer", async (c) => {
    const { text, answers_gate, answers_ask } = await body(c, SteerBody);
    await pipeline.steer(c.req.param("id"), text, { answersGate: answers_gate, answersAsk: answers_ask });
    return c.json({ ok: true });
  });

  // Asks for more changes once the PR is ready to merge or merged: the item runs Build, Gate, PR & CI and Merge again as the next round.
  app.post("/api/items/:id/continue", async (c) => {
    const { text } = await body(c, ContinueBody);
    return c.json(await pipeline.continueItem(c.req.param("id"), text));
  });

  // A tail of the worker's terminal. It is verbatim worker output, so it is sent as plain text for the UI to show as text only.
  app.get("/api/items/:id/peek", async (c) => {
    const lines = Math.min(Math.max(Number(c.req.query("lines") ?? 40) || 40, 1), 200);
    return c.json({ text: await pipeline.peek(c.req.param("id"), lines) });
  });

  // The Lavish page the worker has open for the person to review, if any: a local address from firstmate's and Lavish's own records.
  app.get("/api/items/:id/board", async (c) => c.json(await pipeline.board(c.req.param("id"))));

  // Whether the plan scout wrote a page for review. It is read from firstmate's data folder and has no side effects.
  app.get("/api/items/:id/plan/page", async (c) => c.json(await pipeline.planPage(c.req.param("id"))));

  // Starts or resumes the Lavish session for that page and returns Lavish's own local address. The page itself is never served from here.
  app.post("/api/items/:id/plan/page/open", async (c) => c.json(await pipeline.openPlanPage(c.req.param("id"))));

  // What the worker wrote, for a person to read when it is waiting for a decision. The worker's own words: shown as text, never acted on.
  app.get("/api/items/:id/report", async (c) => c.json({ text: await pipeline.report(c.req.param("id")) }));

  // The dialog a worker's terminal is stopped at, if it is one of Claude Code's. It is the worker's own screen: shown as text, never acted on.
  app.get("/api/items/:id/screen", async (c) => c.json(await pipeline.screen(c.req.param("id"))));

  // Choose an option of that dialog, by the name of the dialog and of the option as they were shown. Presses nothing if the screen has changed.
  app.post("/api/items/:id/screen/answer", async (c) => {
    const { dialog, option } = await body(c, ScreenAnswerBody);
    await pipeline.answerScreen(c.req.param("id"), dialog, option);
    return c.json({ ok: true });
  });

  app.post("/api/items/:id/control", async (c) => {
    const { action } = await body(c, ControlBody);
    await pipeline.control(c.req.param("id"), action);
    return c.json({ ok: true });
  });

  // The no-mistakes gate of an item: its run, findings and rounds, read from the tool. Never an error just because the tool is down:
  // the answer says it is not available, and why.
  app.get("/api/items/:id/gate", async (c) => c.json(await gate.view(c.req.param("id"))));

  // A person's decision at the gate. It goes to the worker holding the decision, as an exact command, after being checked against the run.
  app.post("/api/items/:id/gate/decision", async (c) => c.json(await gate.decide(c.req.param("id"), await body(c, DecisionSchema))));
  // A gate whose worker is gone: whether it can be gone on from the pull request it opened, and doing so.
  app.get("/api/items/:id/gate/continue", async (c) => c.json(await gate.continuation(c.req.param("id"))));
  app.post("/api/items/:id/gate/continue", async (c) => c.json(await gate.continueFromPullRequest(c.req.param("id"))));

  // ---- activity -------------------------------------------------------------
  // GitHub Actions runs and the factory's own events in one list. Reading never waits for GitHub: it answers from the cache and starts a
  // refresh when the cache is old, and `activity.updated` tells open pages when that finished. Only the refresh button forces a fetch.
  app.get("/api/activity", async (c) => c.json(await activity.overview(ActivityQuery.parse(c.req.query()))));
  app.post("/api/activity/refresh", async (c) => {
    const { project } = await body(c, ActivityRefreshBody);
    await activity.refresh({ project, force: true });
    return c.json(await activity.overview({ project }));
  });

  // ---- changes --------------------------------------------------------------
  // The pull requests of each project, with the intent behind each, and one pull request's files on request. Reading answers from the cache
  // the same way activity does, and the files of a pull request are read from GitHub only when it is opened.
  app.get("/api/changes", async (c) => c.json(await changes.overview(ChangesQuery.parse(c.req.query()))));
  app.get("/api/changes/:project/:number", async (c) => {
    const { project, number } = ChangeParams.parse(c.req.param());
    return c.json(await changes.detail(project, number));
  });
  app.post("/api/changes/refresh", async (c) => {
    const { project } = await body(c, ActivityRefreshBody);
    await changes.refresh({ project, force: true });
    return c.json(await changes.overview({ project }));
  });

  // ---- the Claude account ---------------------------------------------------
  // Who Claude Code is signed in as, what the account's folder holds, and what the factory carries from it. Settings come back as a
  // shape with no values, and nothing here ever reads a credential file.
  app.get("/api/claude", async (c) => c.json(await accountOverview(account, claude.login)));
  app.get("/api/claude/item", async (c) => c.json(await getAccountItemDetail(account, c.req.query("id") ?? "")));
  // A new instructions file, agent or command, written from scratch. It goes into the factory, and installing it is its own step.
  app.post("/api/claude/item", async (c) => c.json(await createAccountItem(account, await body(c, NewAccountItemBody)), 201));
  app.get("/api/claude/item/security-review", async (c) => c.json(await getAccountItemSecurity(account, c.req.query("id") ?? "")));
  app.post("/api/claude/item/security-review", async (c) => {
    const { id } = await body(c, AccountIdBody);
    return c.json(await reviewOnce(async () => reviewAccountItemSecurity(account, id, await securityDeps(c))));
  });
  app.post("/api/claude/security-review-all", async (c) => c.json({ results: await reviewOnce(async () => reviewAllAgentsSecurity(account, await securityDeps(c))) }));
  app.post("/api/claude/item/security-fix", async (c) => {
    const { id } = await body(c, AccountIdBody);
    return c.json(await reviewOnce(async () => fixAccountItemSecurity(account, id, await securityDeps(c))));
  });
  app.put("/api/claude/item", async (c) => {
    const { id, content } = await body(c, AccountSaveBody);
    await saveAccountItem(account, id, content);
    return c.json(await getAccountItemDetail(account, id));
  });
  app.delete("/api/claude/item", async (c) => {
    await deleteAccountItem(account, c.req.query("id") ?? "");
    return c.json({ ok: true });
  });
  app.post("/api/claude/adopt", async (c) => c.json(await adoptAccountItem(account, (await body(c, AccountIdBody)).id), 201));
  app.post("/api/claude/pull", async (c) => {
    const { id, overwrite } = await body(c, AccountOverwriteBody);
    return c.json(await pullAccountItem(account, id, { overwrite }));
  });
  app.post("/api/claude/install", async (c) => {
    const { id, overwrite } = await body(c, AccountOverwriteBody);
    return c.json(await installAccountItem(account, id, { overwrite }));
  });
  app.post("/api/claude/uninstall", async (c) => {
    const { id, force } = await body(c, AccountForceBody);
    return c.json(await uninstallAccountItem(account, id, { force }));
  });
  app.post("/api/claude/plugins/record", async (c) => c.json({ recorded: await recordPlugins(account) }));

  // ---- missions -------------------------------------------------------------
  app.get("/api/missions", async (c) => {
    const [checks, settings] = await Promise.all([runner.preflight(), readSettings(home)]);
    return c.json({
      checks,
      // What `missions setup` would fetch, so the screen can say exactly what it is about to download.
      firstmate: { repo: FIRSTMATE_REPO, commit: FIRSTMATE_PINNED, root: firstmateRoot(home) },
      settings: settings.missions,
      supervisor: opts.supervisorStatus?.() ?? null,
    });
  });

  // Fetch firstmate, the third-party code the factory runs missions with. Only on an explicit yes, and never twice at once.
  let setupInFlight: Promise<FirstmateInstallResult> | null = null;
  app.post("/api/missions/setup", async (c) => {
    await body(c, SetupMissionsBody);
    const install = opts.installFirstmate ?? (() => installFirstmate(home, { env: process.env }));
    setupInFlight ??= install().finally(() => {
      setupInFlight = null;
    });
    return c.json(await setupInFlight);
  });

  // Real workers edit trust entries in ~/.claude.json and run unattended. This is where the user says that is fine.
  // ---- the first mate -------------------------------------------------------------------------------------------

  const firstMate = () => {
    if (!opts.firstMate) throw new FactoryError("missions-unavailable", "The first mate is not available here: it needs firstmate to run the missions");
    return opts.firstMate;
  };
  app.get("/api/first-mate", async (c) => c.json(await firstMate().view()));
  // The person's own words, left for the first mate. It reads them when it next looks, and the reply comes back with the messages.
  app.post("/api/first-mate/messages", async (c) => {
    const { text } = await body(c, FirstMateMessageBody);
    return c.json(await firstMate().send(text), 201);
  });
  // Turning it on needs the acknowledgement of what it is, like turning real workers on. Turning it off is always allowed.
  app.post("/api/first-mate/enable", async (c) => {
    const { acknowledge } = await body(c, FirstMateEnableBody);
    return c.json(await firstMate().enable(acknowledge));
  });
  app.post("/api/first-mate/disable", async (c) => c.json(await firstMate().disable()));
  // The first mate's own Claude Code dialogs, such as trusting its folder, answered by the person with the same checks as a worker's.
  app.post("/api/first-mate/screen/answer", async (c) => {
    const { dialog, option } = await body(c, ScreenAnswerBody);
    await firstMate().answerScreen(dialog, option);
    return c.json({ ok: true });
  });

  app.post("/api/missions/confirm", async (c) => {
    const { permission_mode } = await body(c, ConfirmBody);
    const next = await updateMissionsSettings(home, { real_workers_confirmed: true, ...(permission_mode ? { permission_mode } : {}) });
    return c.json({ settings: next.missions });
  });

  registerSystemRoutes(app, { home, version: opts.version ?? "0.0.0", tools: opts.tools, downloadDir: opts.downloadDir, redeployer: opts.redeployer });

  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  app.onError((err, c) => {
    if (err instanceof FactoryError) return c.json({ error: err.message, code: err.code }, STATUS[err.code] ?? 400);
    if (err instanceof ZodError || err instanceof SyntaxError) {
      return c.json({ error: "invalid request body" }, 400);
    }
    console.error(err);
    return c.json({ error: "internal error" }, 500);
  });

  if (opts.webRoot) app.use("*", serveWeb(opts.webRoot));
  return app;
}
