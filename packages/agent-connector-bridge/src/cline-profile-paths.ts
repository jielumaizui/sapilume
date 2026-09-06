import { homedir } from 'node:os';
import { join } from 'node:path';

/** Cline's documented profile override is the sole owner of its public paths. */
export function defaultClineHome(env: NodeJS.ProcessEnv = process.env): string {
  return env['CLINE_HOME'] ?? join(env['HOME'] ?? homedir(), '.cline');
}

export function defaultClinePluginDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(defaultClineHome(env), 'plugins');
}

/** Cline's public session-manifest and messages directory; never its private database. */
export function defaultClineSessionDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(defaultClineHome(env), 'data', 'sessions');
}
