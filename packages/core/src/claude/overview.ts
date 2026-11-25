import { type AccountInventory, accountInventory } from "./items";
import { type ClaudeLogin, type ClaudeLoginReader, KEEP_API_ENV, apiEnvPresent } from "./login";
import type { AccountContext } from "./paths";
import { type PluginsView, pluginsView } from "./plugins";
import { type SettingsFile, summarizeSettings } from "./settings";

export interface AccountOverview {
  config_dir: string;
  login: ClaudeLogin;
  /** Names of API billing variables set in the factory's own environment. Never their values. */
  api_env: string[];
  /** Workers and the gate are started without them, unless FACTORY_KEEP_API_ENV=1. */
  api_env_removed: boolean;
  inventory: AccountInventory;
  plugins: PluginsView;
  settings: SettingsFile[];
}

/** What the Claude account screen shows. */
export async function accountOverview(ctx: AccountContext, reader: ClaudeLoginReader, env: NodeJS.ProcessEnv = process.env): Promise<AccountOverview> {
  const [login, inventory, plugins, settings] = await Promise.all([reader.read(), accountInventory(ctx), pluginsView(ctx), summarizeSettings(ctx.configDir)]);
  return {
    config_dir: ctx.configDir,
    login,
    api_env: apiEnvPresent(env),
    api_env_removed: env[KEEP_API_ENV] !== "1",
    inventory,
    plugins,
    settings,
  };
}
