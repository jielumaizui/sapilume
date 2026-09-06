import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { type OpenClawCommandResult, type OpenClawCommandRunner, processOpenClawCommandRunner } from './openclaw-cli.js';
import { OPENCLAW_HOOKS_PATH, OPENCLAW_PLUGIN_ID } from './openclaw-plugin-definition.js';

export const WINDOWS_OPENCLAW_HOOKS_PATH = OPENCLAW_HOOKS_PATH;

export interface WindowsOpenClawPluginState {
  readonly registered: boolean;
  readonly exactRegistration: boolean;
  readonly enabled: boolean;
  readonly hooks: Readonly<{ allowConversationAccess: boolean; allowPromptInjection: boolean }> | null;
}

export interface WindowsOpenClawCommandOptions {
  readonly executable?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly runner?: OpenClawCommandRunner;
}

function exactPath(value: unknown, expected: string): boolean {
  if (typeof value !== 'string') return false;
  try {
    return realpathSync.native(resolve(value)).toLowerCase() === realpathSync.native(resolve(expected)).toLowerCase();
  } catch {
    return resolve(value).toLowerCase() === resolve(expected).toLowerCase();
  }
}

function parseHooks(value: unknown): WindowsOpenClawPluginState['hooks'] {
  if (value === undefined) return null;
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`refusing to replace or remove foreign OpenClaw settings under: ${WINDOWS_OPENCLAW_HOOKS_PATH}`);
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => key !== 'allowConversationAccess' && key !== 'allowPromptInjection') || keys.some((key) => record[key] !== true))
    throw new Error(`refusing to replace or remove foreign OpenClaw settings under: ${WINDOWS_OPENCLAW_HOOKS_PATH}`);
  return Object.freeze({
    allowConversationAccess: record['allowConversationAccess'] === true,
    allowPromptInjection: record['allowPromptInjection'] === true,
  });
}

function configState(result: OpenClawCommandResult): Readonly<{ state: WindowsOpenClawPluginState; inspect: boolean }> {
  if (result.exitCode !== 0) {
    if (/Config path not found/u.test(`${result.stdout}\n${result.stderr}`))
      return Object.freeze({ state: Object.freeze({ registered: false, exactRegistration: false, enabled: false, hooks: null }), inspect: false });
    throw new Error(`config get plugins failed: ${(result.stderr || result.stdout).trim()}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    throw new Error('config get plugins returned invalid JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('config get plugins returned invalid JSON');
  const plugins = value as Record<string, unknown>;
  const load = plugins['load'];
  const entries = plugins['entries'];
  if (
    (load !== undefined && (typeof load !== 'object' || load === null || Array.isArray(load))) ||
    (entries !== undefined && (typeof entries !== 'object' || entries === null || Array.isArray(entries)))
  )
    throw new Error('config get plugins returned invalid JSON');
  const paths = (load as Record<string, unknown> | undefined)?.['paths'] ?? [];
  if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')) throw new Error('config get plugins returned invalid JSON');
  const entry = (entries as Record<string, unknown> | undefined)?.[OPENCLAW_PLUGIN_ID];
  if (entry !== undefined && (typeof entry !== 'object' || entry === null || Array.isArray(entry))) throw new Error('config get plugins returned invalid JSON');
  const entryRecord = entry as Record<string, unknown> | undefined;
  return Object.freeze({
    // Configured paths are discovery candidates, not the selected plugin.
    // Only `plugins inspect` can identify the first-ranked root for this ID.
    state: Object.freeze({ registered: false, exactRegistration: false, enabled: false, hooks: parseHooks(entryRecord?.['hooks']) }),
    inspect: paths.length > 0 || entryRecord !== undefined,
  });
}

function inspectState(result: OpenClawCommandResult, root: string): Pick<WindowsOpenClawPluginState, 'registered' | 'exactRegistration' | 'enabled'> {
  if (result.exitCode !== 0) {
    if (/Plugin not found/u.test(`${result.stdout}\n${result.stderr}`)) return { registered: false, exactRegistration: false, enabled: false };
    throw new Error(`plugin inspect failed: ${(result.stderr || result.stdout).trim()}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    throw new Error('OpenClaw plugin inspect output is invalid');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('OpenClaw plugin inspect output is invalid');
  const record = value as Record<string, unknown>;
  const plugin = record['plugin'];
  const install = record['install'];
  if (typeof plugin !== 'object' || plugin === null || Array.isArray(plugin) || typeof install !== 'object' || install === null || Array.isArray(install))
    throw new Error('OpenClaw plugin inspect output is incomplete');
  const pluginRecord = plugin as Record<string, unknown>;
  const installRecord = install as Record<string, unknown>;
  return {
    registered: true,
    exactRegistration: pluginRecord['id'] === OPENCLAW_PLUGIN_ID && exactPath(pluginRecord['rootDir'], root) && exactPath(installRecord['installPath'], root),
    enabled: pluginRecord['enabled'] === true,
  };
}

export async function queryWindowsOpenClawPluginState(root: string, options: WindowsOpenClawCommandOptions = {}): Promise<WindowsOpenClawPluginState> {
  const runner = options.runner ?? processOpenClawCommandRunner;
  const command = (args: readonly string[]) =>
    runner.run({
      executable: options.executable ?? 'openclaw',
      args,
      environment: options.environment ?? process.env,
      timeoutMs: options.timeoutMs ?? 15_000,
    });
  const observed = configState(await command(['config', 'get', 'plugins', '--json']));
  if (!observed.inspect) return observed.state;
  return Object.freeze({ ...inspectState(await command(['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json']), root), hooks: observed.state.hooks });
}

export function windowsOpenClawPluginStateError(state: WindowsOpenClawPluginState): string | null {
  if (!state.registered) return 'OpenClaw plugin is not registered';
  if (!state.exactRegistration) return 'OpenClaw registered plugin does not point to Sapilume-owned root';
  if (!state.enabled) return 'OpenClaw plugin is not enabled';
  if (!state.hooks?.allowConversationAccess || !state.hooks.allowPromptInjection) return 'required OpenClaw hooks are not enabled';
  return null;
}
