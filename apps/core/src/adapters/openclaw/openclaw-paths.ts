import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { openClawInstallationIdPathForDataDir } from '@sapilume/contracts/openclaw-connector-extension-contract';

/** Public OpenClaw state/config locations; callers can inject isolated values. */
export function defaultOpenClawStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['OPENCLAW_STATE_DIR'] ?? join(env['HOME'] ?? homedir(), '.openclaw');
}

export function defaultOpenClawConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env['OPENCLAW_CONFIG_PATH'] ?? join(defaultOpenClawStateDir(env), 'openclaw.json');
}

export function defaultOpenClawPluginRoot(dataDir: string): string {
  return dirname(openClawInstallationIdPathForDataDir(dataDir));
}

export function defaultOpenClawSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(defaultOpenClawStateDir(env), 'agents', 'main', 'sessions');
}
