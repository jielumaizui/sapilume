import { homedir } from 'node:os';
import { join } from 'node:path';

export const HERMES_SAPILUME_PLUGIN_NAME = 'sapilume';

/** Hermes profiles are selected by HERMES_HOME; HOME remains the OS-user home. */
export function defaultHermesHome(env: NodeJS.ProcessEnv = process.env): string {
  return env['HERMES_HOME'] ?? join(env['HOME'] ?? homedir(), '.hermes');
}

export function defaultHermesPluginDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(defaultHermesHome(env), 'plugins', HERMES_SAPILUME_PLUGIN_NAME);
}
