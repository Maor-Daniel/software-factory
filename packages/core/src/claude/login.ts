import { tmpdir } from "node:os";
import { z } from "zod";
import { type ExecFn, nodeExec } from "../missions/firstmate/scripts";

/**
 * Environment variables that make Claude Code bill an API account, or talk to another provider, instead of using the claude.ai subscription.
 * Workers and the gate inherit the factory's environment, so a stray one of these would quietly move every run off the subscription.
 */
export const API_BILLING_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

/** Only the names, never the values. */
export function apiEnvPresent(env: NodeJS.ProcessEnv): string[] {
  return API_BILLING_ENV.filter((name) => (env[name] ?? "") !== "");
}

/** An explicit opt-out, for someone who really does run the agents on an API key. */
export const KEEP_API_ENV = "FACTORY_KEEP_API_ENV";

/** The environment agents get: the factory's own, minus what would move them off the subscription. */
export function withoutApiEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  if (env[KEEP_API_ENV] === "1") return out;
  for (const name of API_BILLING_ENV) delete out[name];
  return out;
}

/** `claude auth status --json`. The account's email and organisation are in it too, and are deliberately never read. */
const StatusSchema = z
  .object({
    loggedIn: z.boolean().default(false),
    authMethod: z.string().nullish(),
    apiProvider: z.string().nullish(),
    subscriptionType: z.string().nullish(),
    loginExpiresAt: z.string().nullish(),
  })
  .passthrough();

export interface ClaudeLogin {
  installed: boolean;
  logged_in: boolean;
  /** Signed in with a claude.ai subscription, straight to Anthropic. */
  subscription: boolean;
  /** claude.ai for the subscription, or what else the CLI says it uses. */
  method: string | null;
  provider: string | null;
  /** pro, max, team, and so on. */
  plan: string | null;
  expires_at: string | null;
  /** Why this is not the subscription, in words for a person. */
  problem: string | null;
}

export interface ClaudeLoginOptions {
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
  bin?: string;
  cacheMs?: number;
}

/**
 * Asks the Claude Code CLI who it is signed in as, the way a worker would be: with the environment agents get.
 * It never reads a credential file. The CLI reports its own status.
 */
export class ClaudeLoginReader {
  private readonly exec: ExecFn;
  private readonly bin: string;
  private readonly cacheMs: number;
  private seen: { at: number; login: ClaudeLogin } | null = null;

  constructor(private readonly opts: ClaudeLoginOptions = {}) {
    this.exec = opts.exec ?? nodeExec;
    this.bin = opts.bin ?? "claude";
    this.cacheMs = opts.cacheMs ?? 10_000;
  }

  async read(fresh = false): Promise<ClaudeLogin> {
    if (!fresh && this.seen && Date.now() - this.seen.at < this.cacheMs) return this.seen.login;
    const login = await this.ask();
    this.seen = { at: Date.now(), login };
    return login;
  }

  private async ask(): Promise<ClaudeLogin> {
    const none = (problem: string, extra: Partial<ClaudeLogin> = {}): ClaudeLogin => ({
      installed: true,
      logged_in: false,
      subscription: false,
      method: null,
      provider: null,
      plan: null,
      expires_at: null,
      problem,
      ...extra,
    });

    const env = withoutApiEnv(this.opts.env ?? process.env);
    const res = await this.exec(this.bin, ["auth", "status", "--json"], { env, cwd: tmpdir(), timeoutMs: 20_000 });
    if (res.code === 127) return none("Claude Code is not installed, or is not on the PATH of the factory server", { installed: false });

    let parsed: z.infer<typeof StatusSchema>;
    try {
      parsed = StatusSchema.parse(JSON.parse(res.stdout));
    } catch {
      return none("Claude Code did not report its sign-in status in a form the factory can read");
    }

    const method = parsed.authMethod ?? null;
    const provider = parsed.apiProvider ?? null;
    const login: ClaudeLogin = {
      installed: true,
      logged_in: parsed.loggedIn,
      subscription: parsed.loggedIn && method === "claude.ai" && (provider === null || provider === "firstParty"),
      method,
      provider,
      plan: parsed.subscriptionType ?? null,
      expires_at: parsed.loginExpiresAt ?? null,
      problem: null,
    };
    if (!login.logged_in) login.problem = "Claude Code is not signed in. Run `claude auth login`";
    else if (method !== "claude.ai") login.problem = `Claude Code is signed in with ${method ?? "something other than"} the claude.ai subscription, so runs would not use it`;
    else if (provider !== null && provider !== "firstParty") login.problem = `Claude Code is set to use ${provider}, not the claude.ai subscription directly`;
    return login;
  }
}
