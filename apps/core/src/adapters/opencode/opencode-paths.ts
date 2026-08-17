import { homedir } from 'node:os';
import { join } from 'node:path';

/** OpenCode's documented global configuration and plugin locations. */
export function defaultOpenCodeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['OPENCODE_CONFIG_DIR'] ?? join(
    env['XDG_CONFIG_HOME'] ?? join(env['HOME'] ?? homedir(), '.config'),
    'opencode',
  );
}

export function defaultOpenCodePluginDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(defaultOpenCodeConfigDir(env), 'plugins');
}
