import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve, sep, toNamespacedPath } from 'node:path';
import { z } from 'zod';
import { cleanupAndRethrow } from '../../support/resource-cleanup.js';
import { openDiagnosticReadonlyDatabase } from '../sqlite/diagnostic-readonly-database.js';
import { isOpenClawConfigPathAbsent, type OpenClawCommandResult, type OpenClawCommandRunner, processOpenClawCommandRunner } from './openclaw-cli.js';
import { OPENCLAW_HOOKS_PATH, OPENCLAW_PLUGIN_ID } from './openclaw-plugin-definition.js';

export const OPENCLAW_PUBLIC_CONFIG_HOOKS_PATH = OPENCLAW_HOOKS_PATH;
export const OPENCLAW_PROMPT_PERMISSION_KEYS = ['allowPromptModification', 'allowPromptInjection'] as const;
export const OpenClawRegistrationInstanceSchema = z.uuidv4();

export class OpenClawRegistryStorageSchemaUnsupported extends Error {}

const OPENCLAW_EMPTY_ACCEPTED_SURFACE = Object.freeze({
  channels: Object.freeze([]),
  providers: Object.freeze([]),
  tools: Object.freeze([]),
  contracts: Object.freeze([]),
  hooks: Object.freeze([]),
  mcpServers: Object.freeze([]),
  cliCommands: Object.freeze([]),
  cliBackends: Object.freeze([]),
  skills: Object.freeze([]),
  dangerousConfigFlags: Object.freeze([]),
});
const OPENCLAW_EMPTY_ACCEPTED_SURFACE_JSON = JSON.stringify(OPENCLAW_EMPTY_ACCEPTED_SURFACE);
const OPENCLAW_EMPTY_ACCEPTED_SURFACE_HASH = createHash('sha256').update(OPENCLAW_EMPTY_ACCEPTED_SURFACE_JSON).digest('hex');

export interface OpenClawPublicConfigPluginState {
  readonly pluginPolicy: Readonly<{
    enabled: boolean | null;
    allow: readonly string[] | null;
    deny: readonly string[] | null;
    slots: Readonly<{ memory?: string; contextEngine?: string }> | null;
  }>;
  readonly installRecord: Readonly<Record<string, string>> | null;
  readonly loadPaths: readonly string[] | null;
  readonly entryPresent: boolean;
  readonly configuredEnabled: boolean | null;
  readonly registered: boolean;
  readonly exactRegistration: boolean;
  readonly enabled: boolean;
  readonly hooks: Readonly<{ allowConversationAccess: boolean; allowPromptInjection: boolean }> | null;
}

export interface OpenClawPublicConfigCommandOptions {
  readonly executable?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly runner?: OpenClawCommandRunner;
}

function exactPath(value: unknown, expected: string): boolean {
  if (typeof value !== 'string') return false;
  const equal = (left: string, right: string) => (sep === '\\' ? left.toLowerCase() === right.toLowerCase() : left === right);
  try {
    return equal(realpathSync.native(resolve(value)), realpathSync.native(resolve(expected)));
  } catch {
    return equal(resolve(value), resolve(expected));
  }
}

function exactEmptyAcceptedSurface(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const expectedKeys = Object.keys(OPENCLAW_EMPTY_ACCEPTED_SURFACE);
  return (
    Object.keys(record).length === expectedKeys.length && expectedKeys.every((key) => Array.isArray(record[key]) && (record[key] as unknown[]).length === 0)
  );
}

function parseHooks(value: unknown): OpenClawPublicConfigPluginState['hooks'] {
  if (value === undefined) return null;
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`refusing to replace or remove foreign OpenClaw settings under: ${OPENCLAW_PUBLIC_CONFIG_HOOKS_PATH}`);
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const promptKeys = OPENCLAW_PROMPT_PERMISSION_KEYS.filter((key) => Object.hasOwn(record, key));
  if (
    promptKeys.length > 1 ||
    keys.some((key) => (key !== 'allowConversationAccess' && !promptKeys.some((promptKey) => promptKey === key)) || record[key] !== true)
  )
    throw new Error(`refusing to replace or remove foreign OpenClaw settings under: ${OPENCLAW_PUBLIC_CONFIG_HOOKS_PATH}`);
  return Object.freeze({
    allowConversationAccess: record['allowConversationAccess'] === true,
    allowPromptInjection: promptKeys.length === 1,
  });
}

function pluginPolicy(plugins: Record<string, unknown>): OpenClawPublicConfigPluginState['pluginPolicy'] {
  const enabled = plugins['enabled'];
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('OpenClaw global plugin enabled setting is invalid');
  const lists: { allow: readonly string[] | null; deny: readonly string[] | null } = { allow: null, deny: null };
  for (const key of ['allow', 'deny'] as const) {
    const value = plugins[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) throw new Error(`OpenClaw plugin ${key} setting is invalid`);
    lists[key] = Object.freeze([...value] as string[]);
  }
  const slots = plugins['slots'];
  if (
    slots !== undefined &&
    (typeof slots !== 'object' ||
      slots === null ||
      Array.isArray(slots) ||
      Object.entries(slots).some(([key, value]) => (key !== 'memory' && key !== 'contextEngine') || typeof value !== 'string'))
  )
    throw new Error('OpenClaw plugin slots setting is invalid');
  return Object.freeze({ enabled: enabled ?? null, ...lists, slots: slots === undefined ? null : Object.freeze({ ...slots }) });
}

function configState(result: OpenClawCommandResult): Readonly<{ state: OpenClawPublicConfigPluginState; inspect: boolean }> {
  if (result.exitCode !== 0) {
    if (isOpenClawConfigPathAbsent(result, 'plugins'))
      return Object.freeze({
        state: Object.freeze({
          pluginPolicy: pluginPolicy({}),
          installRecord: null,
          loadPaths: null,
          entryPresent: false,
          configuredEnabled: null,
          registered: false,
          exactRegistration: false,
          enabled: false,
          hooks: null,
        }),
        inspect: false,
      });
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
  const paths = (load as Record<string, unknown> | undefined)?.['paths'];
  if (paths !== undefined && (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')))
    throw new Error('config get plugins returned invalid JSON');
  const loadPaths = paths === undefined ? null : Object.freeze([...paths] as string[]);
  const entry = (entries as Record<string, unknown> | undefined)?.[OPENCLAW_PLUGIN_ID];
  if (entry !== undefined && (typeof entry !== 'object' || entry === null || Array.isArray(entry))) throw new Error('config get plugins returned invalid JSON');
  const entryRecord = entry as Record<string, unknown> | undefined;
  const pluginConfig = entryRecord?.['config'];
  if (
    (pluginConfig !== undefined &&
      (typeof pluginConfig !== 'object' || pluginConfig === null || Array.isArray(pluginConfig) || Object.keys(pluginConfig).length > 0)) ||
    (entryRecord !== undefined && Object.keys(entryRecord).some((key) => key !== 'enabled' && key !== 'hooks' && key !== 'config'))
  ) {
    throw new Error('refusing to replace or remove foreign OpenClaw plugin entry settings');
  }
  const configuredEnabled = entryRecord?.['enabled'];
  if (configuredEnabled !== undefined && typeof configuredEnabled !== 'boolean') throw new Error('OpenClaw plugin enabled setting is invalid');
  return Object.freeze({
    // Configured paths are discovery candidates, not the selected plugin.
    // Only `plugins inspect` can identify the first-ranked root for this ID.
    state: Object.freeze({
      pluginPolicy: pluginPolicy(plugins),
      installRecord: null,
      loadPaths,
      entryPresent: entryRecord !== undefined,
      configuredEnabled: configuredEnabled ?? null,
      registered: false,
      exactRegistration: false,
      enabled: false,
      hooks: parseHooks(entryRecord?.['hooks']),
    }),
    inspect: (loadPaths?.length ?? 0) > 0 || entryRecord !== undefined,
  });
}

export function openClawPublicConfigOwnedPathReferences(
  state: OpenClawPublicConfigPluginState,
  root: string,
): readonly Readonly<{ index: number; path: string }>[] {
  return (state.loadPaths ?? []).flatMap((path, index) => (exactPath(path, root) ? [{ index, path }] : []));
}

function inspectState(result: OpenClawCommandResult, root: string): Pick<OpenClawPublicConfigPluginState, 'registered' | 'exactRegistration' | 'enabled'> {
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

function registryInstallRecord(result: OpenClawCommandResult, root: string, environment: NodeJS.ProcessEnv): OpenClawPublicConfigPluginState['installRecord'] {
  if (result.exitCode !== 0) throw new Error(`plugin registry failed: ${(result.stderr || result.stdout).trim()}`);
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    throw new Error('OpenClaw plugin registry output is invalid');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('OpenClaw plugin registry output is invalid');
  const registry = value as Record<string, unknown>;
  const state = registry['state'];
  if (typeof state !== 'string' || !['missing', 'fresh', 'stale'].includes(state)) throw new Error('OpenClaw plugin registry state is invalid');
  const persisted = registry['persisted'];
  if (persisted === null && state === 'missing') {
    const stateRoot = environment['OPENCLAW_STATE_DIR']?.trim();
    if (!stateRoot || !isAbsolute(stateRoot)) throw new Error('OpenClaw missing registry requires an explicit absolute state directory');
    const database = join(stateRoot, 'state', 'openclaw.sqlite');
    let databasePresent = false;
    try {
      const info = lstatSync(database);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('OpenClaw registry storage is not a regular database file');
      databasePresent = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const unaccountedPaths = databasePresent
      ? [join(stateRoot, 'plugins', 'installs.json')]
      : [`${database}-wal`, `${database}-shm`, `${database}-journal`, join(stateRoot, 'plugins', 'installs.json')];
    for (const path of unaccountedPaths) {
      try {
        lstatSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      throw new Error('OpenClaw missing registry cannot prove absence while its state storage exists');
    }
    if (databasePresent) {
      const reader = openDiagnosticReadonlyDatabase(toNamespacedPath(database), 1_000);
      try {
        const version = reader.get<{ user_version: number }>('PRAGMA user_version');
        let presenceQuery: string;
        switch (version?.user_version) {
          case 1:
            presenceQuery = "SELECT 1 AS present FROM installed_plugin_index WHERE index_key = 'installed-plugin-index' LIMIT 1";
            break;
          case 36:
            // OpenClaw 2026.11.8 stores its installed index in machine state.
            presenceQuery = "SELECT 1 AS present FROM config_machine_state WHERE state_key = 'plugins.installedIndex' LIMIT 1";
            break;
          default:
            throw new OpenClawRegistryStorageSchemaUnsupported('OpenClaw registry storage schema version is unsupported');
        }
        if (reader.get(presenceQuery) !== undefined) throw new Error('OpenClaw missing registry cannot prove absence while its index row exists');
      } catch (error) {
        cleanupAndRethrow(error, 'OpenClaw registry observation and reader cleanup failed', [() => reader.close()]);
      }
      reader.close();
    }
    return null;
  }
  if (registry['state'] === 'missing' || typeof persisted !== 'object' || persisted === null || Array.isArray(persisted))
    throw new Error('OpenClaw plugin registry output is incomplete');
  const records = (persisted as Record<string, unknown>)['installRecords'];
  if (typeof records !== 'object' || records === null || Array.isArray(records)) throw new Error('OpenClaw plugin registry install records are invalid');
  const record = (records as Record<string, unknown>)[OPENCLAW_PLUGIN_ID];
  if (record === undefined) return null;
  if (typeof record !== 'object' || record === null || Array.isArray(record)) throw new Error('OpenClaw plugin install record is invalid');
  const fields = record as Record<string, unknown>;
  const consentFields = ['acceptedSurface', 'acceptedSurfaceHash', 'acceptedSurfaceAt'] as const;
  const consentFieldCount = consentFields.filter((key) => fields[key] !== undefined).length;
  if (
    fields['source'] !== 'path' ||
    !exactPath(fields['sourcePath'], root) ||
    !exactPath(fields['installPath'], root) ||
    (fields['registrationId'] !== undefined && !OpenClawRegistrationInstanceSchema.safeParse(fields['registrationId']).success) ||
    (consentFieldCount !== 0 &&
      (consentFieldCount !== consentFields.length ||
        !exactEmptyAcceptedSurface(fields['acceptedSurface']) ||
        fields['acceptedSurfaceHash'] !== OPENCLAW_EMPTY_ACCEPTED_SURFACE_HASH ||
        typeof fields['acceptedSurfaceAt'] !== 'string')) ||
    Object.entries(fields).some(
      ([key, field]) =>
        !['source', 'sourcePath', 'installPath', 'version', 'installedAt', 'registrationId', ...consentFields].includes(key) ||
        (key !== 'acceptedSurface' && typeof field !== 'string'),
    )
  )
    throw new Error('refusing to replace or remove a foreign OpenClaw install record');
  return Object.freeze(
    Object.fromEntries(
      Object.entries(fields)
        .map(([key, field]) => [key, key === 'acceptedSurface' ? OPENCLAW_EMPTY_ACCEPTED_SURFACE_JSON : field] as const)
        .sort(([left], [right]) => left.localeCompare(right)),
    ) as Record<string, string>,
  );
}

export async function queryOpenClawPublicConfigPluginState(
  root: string,
  options: OpenClawPublicConfigCommandOptions = {},
): Promise<OpenClawPublicConfigPluginState> {
  const runner = options.runner ?? processOpenClawCommandRunner;
  const command = (args: readonly string[]) =>
    runner.run({
      executable: options.executable ?? 'openclaw',
      args,
      environment: options.environment ?? process.env,
      timeoutMs: options.timeoutMs ?? 15_000,
    });
  const observed = configState(await command(['config', 'get', 'plugins', '--json']));
  const installRecord = registryInstallRecord(await command(['plugins', 'registry', '--json']), root, options.environment ?? process.env);
  if (!observed.inspect && installRecord === null) return observed.state;
  return Object.freeze({ ...observed.state, installRecord, ...inspectState(await command(['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json']), root) });
}

export function openClawPublicConfigPluginStateError(state: OpenClawPublicConfigPluginState): string | null {
  if (state.pluginPolicy.enabled === false) return 'OpenClaw plugins are globally disabled';
  if (!state.registered) return 'OpenClaw plugin is not registered';
  if (!state.exactRegistration) return 'OpenClaw registered plugin does not point to Sapilume-owned root';
  if (!state.enabled) return 'OpenClaw plugin is not enabled';
  if (!state.hooks?.allowConversationAccess || !state.hooks.allowPromptInjection) return 'required OpenClaw hooks are not enabled';
  return null;
}
