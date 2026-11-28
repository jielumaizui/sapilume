import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import type { OpenClawCommandRunner } from './openclaw-cli.js';
import { OPENCLAW_PLUGIN_ENTRY_FILENAME, OPENCLAW_PLUGIN_ID } from './openclaw-plugin-definition.js';
import { OpenClawPluginInstallFailed, OpenClawPluginRootInstaller } from './openclaw-plugin-root-installer.js';
import { OpenClawPublicConfigPluginInstaller } from './openclaw-public-config-plugin-installer.js';
import { queryOpenClawPublicConfigPluginState } from './openclaw-public-config-plugin-observation.js';
import { OpenClawPublicConfigPluginProbe } from './openclaw-public-config-plugin-probe.js';

const roots: string[] = [];

class FailingIdentityOpenClawPublicConfigPluginInstaller extends OpenClawPublicConfigPluginInstaller {
  override applyInstallationIdentity(): void {
    super.applyInstallationIdentity();
    throw new Error('injected post-publication failure');
  }
}

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'OpenClaw installer fixture cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-installer-'));
  roots.push(root);
  const pluginRoot = join(root, 'data', 'agent-extensions', 'openclaw');
  let installed = false;
  let installRecordRoot: string | null = null;
  let registrationRoot = pluginRoot;
  let configuredRoots: string[] = [];
  let hooks: Record<string, unknown> | null = null;
  let entryPresent = false;
  let configuredEnabled: boolean | null = null;
  let persistConfigSets = true;
  let persistConfigUnsets = true;
  let beforeNextConfigMutation: (() => void) | null = null;
  const calls: string[][] = [];
  const runner: OpenClawCommandRunner = {
    run: async ({ args }) => {
      calls.push([...args]);
      if (args[0] === 'config' && args[1] === 'get' && args[2] === `channels.${OPENCLAW_PLUGIN_ID}`)
        return { exitCode: 1, stdout: '', stderr: 'Config path not found' };
      if (args[0] === 'plugins' && args[1] === 'registry')
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            state: 'fresh',
            persisted: {
              installRecords:
                installRecordRoot === null
                  ? {}
                  : {
                      [OPENCLAW_PLUGIN_ID]: { source: 'path', sourcePath: installRecordRoot, installPath: installRecordRoot },
                    },
            },
          }),
        };
      if (args[0] === 'plugins' && args[1] === 'inspect')
        return installed
          ? {
              exitCode: 0,
              stdout: JSON.stringify({
                plugin: { id: OPENCLAW_PLUGIN_ID, rootDir: registrationRoot, enabled: configuredEnabled !== false },
                install: { installPath: registrationRoot },
              }),
              stderr: '',
            }
          : { exitCode: 1, stdout: '', stderr: 'Plugin not found: sapilume-openclaw' };
      if (args[0] === 'plugins' && args[1] === 'install') {
        installed = true;
        installRecordRoot = pluginRoot;
        entryPresent = true;
        configuredEnabled = true;
        configuredRoots = [pluginRoot];
        registrationRoot = pluginRoot;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'plugins' && args[1] === 'uninstall') {
        installed = false;
        installRecordRoot = null;
        configuredRoots = [];
        entryPresent = true;
        configuredEnabled = false;
        hooks = null;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'plugins' && (args[1] === 'enable' || args[1] === 'disable')) {
        entryPresent = true;
        configuredEnabled = args[1] === 'enable';
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'config' && args[1] === 'set') {
        const mutation = beforeNextConfigMutation;
        beforeNextConfigMutation = null;
        mutation?.();
        if (persistConfigSets) {
          entryPresent = true;
          if (args[2] === `plugins.entries.${OPENCLAW_PLUGIN_ID}`) {
            const entry = JSON.parse(args[3]!) as { enabled?: boolean; hooks?: Record<string, unknown> };
            configuredEnabled = entry.enabled ?? null;
            hooks = entry.hooks ?? null;
          } else {
            hooks ??= {};
            hooks[args[2]!.split('.').at(-1)!] = JSON.parse(args[3]!) as boolean;
          }
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'config' && args[1] === 'get')
        return args[2] === 'plugins'
          ? installed || entryPresent || hooks !== null
            ? {
                exitCode: 0,
                stdout: JSON.stringify({
                  load: { paths: configuredRoots },
                  entries:
                    entryPresent || hooks !== null
                      ? {
                          [OPENCLAW_PLUGIN_ID]: { ...(configuredEnabled === null ? {} : { enabled: configuredEnabled }), ...(hooks === null ? {} : { hooks }) },
                        }
                      : {},
                }),
                stderr: '',
              }
            : { exitCode: 1, stdout: '', stderr: 'Config path not found' }
          : hooks !== null
            ? { exitCode: 0, stdout: JSON.stringify(hooks), stderr: '' }
            : { exitCode: 1, stdout: '', stderr: 'Config path not found' };
      if (args[0] === 'config' && args[1] === 'unset') {
        const mutation = beforeNextConfigMutation;
        beforeNextConfigMutation = null;
        mutation?.();
        if (persistConfigUnsets) {
          if (args[2] === `plugins.entries.${OPENCLAW_PLUGIN_ID}`) {
            entryPresent = false;
            configuredEnabled = null;
            hooks = null;
          } else if (args[2] === 'plugins.entries.sapilume-openclaw.hooks') hooks = null;
          else if (hooks !== null) delete hooks[args[2]!.split('.').at(-1)!];
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  const expectation = {
    bridgePluginPath: join(root, 'runtime', 'plugin.js'),
    dataDir: join(root, 'data'),
    installationIdPath: join(pluginRoot, OPENCLAW_INSTALLATION_ID_FILENAME),
    installationId: '3d788285-9e22-4c51-a87e-86a063d06e3b',
  } as const;
  const options = { runner, environment: {}, executable: 'openclaw-test', platform: 'win32' } as const;
  return {
    root,
    pluginRoot,
    expectation,
    options,
    calls,
    registerWithoutFiles: () => {
      installed = true;
      installRecordRoot = pluginRoot;
      configuredRoots = [pluginRoot];
    },
    registerForeign: () => {
      installed = true;
      registrationRoot = join(root, 'foreign-openclaw');
      installRecordRoot = pluginRoot;
      configuredRoots = [registrationRoot];
    },
    selectBeforeExpectedRoot: () => {
      installed = true;
      registrationRoot = join(root, 'old-same-id-openclaw');
      installRecordRoot = pluginRoot;
      configuredRoots = [registrationRoot, pluginRoot];
    },
    retainOnlyConversationHook: () => {
      hooks = { allowConversationAccess: true };
    },
    retainEmptyHooks: () => {
      hooks = {};
    },
    retainEntry: (registered: boolean, enabled: boolean | null, originalHooks: Record<string, unknown> | null) => {
      installed = registered;
      installRecordRoot = registered ? pluginRoot : null;
      configuredRoots = registered ? [pluginRoot] : [];
      entryPresent = true;
      configuredEnabled = enabled;
      hooks = originalHooks === null ? null : { ...originalHooks };
    },
    retainHooksWithoutRegistration: () => {
      installed = false;
      hooks = { allowConversationAccess: true, allowPromptInjection: true };
    },
    ignoreConfigSets: () => {
      persistConfigSets = false;
    },
    ignoreConfigUnsets: () => {
      persistConfigUnsets = false;
    },
    persistConfigUnsets: () => {
      persistConfigUnsets = true;
    },
    beforeNextConfigMutation: (mutation: () => void) => {
      beforeNextConfigMutation = mutation;
    },
    currentHooks: () => hooks,
    installer: new OpenClawPublicConfigPluginInstaller(expectation, options),
    probe: new OpenClawPublicConfigPluginProbe(expectation, options),
  };
}

describe('OpenClaw plugin installer', () => {
  it.each([
    { tools: [] as string[], accepted: true },
    { tools: [], accepted: true, registrationId: '6599e917-af7f-4758-b61b-bc15cecb85a1' },
    { tools: [], accepted: false, registrationId: 'invalid-instance' },
    { tools: ['foreign-tool'], accepted: false },
  ])('accepts only the exact owned OpenClaw install record ($accepted)', async ({ tools, accepted, registrationId }) => {
    const sample = fixture();
    const acceptedSurface = {
      channels: [],
      providers: [],
      tools,
      contracts: [],
      hooks: [],
      mcpServers: [],
      cliCommands: [],
      cliBackends: [],
      skills: [],
      dangerousConfigFlags: [],
    };
    const record = {
      source: 'path',
      sourcePath: sample.pluginRoot,
      installPath: sample.pluginRoot,
      version: '1.0.0',
      installedAt: '2026-09-15T00:00:00.000Z',
      ...(registrationId === undefined ? {} : { registrationId }),
      acceptedSurface,
      acceptedSurfaceHash: 'e9ee055fdf3a7d0f5c8f4db342886ceca40fecac78cbd94febb73acd562e45fd',
      acceptedSurfaceAt: '2026-09-15T00:00:00.000Z',
    };
    const runner: OpenClawCommandRunner = {
      run: async ({ args }) => {
        const command = args.join(' ');
        if (command === 'config get plugins --json')
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              load: { paths: [sample.pluginRoot] },
              entries: { [OPENCLAW_PLUGIN_ID]: { enabled: true, config: {} } },
            }),
            stderr: '',
          };
        if (command === 'plugins registry --json')
          return { exitCode: 0, stdout: JSON.stringify({ state: 'fresh', persisted: { installRecords: { [OPENCLAW_PLUGIN_ID]: record } } }), stderr: '' };
        if (command === `plugins inspect ${OPENCLAW_PLUGIN_ID} --json`)
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              plugin: { id: OPENCLAW_PLUGIN_ID, rootDir: sample.pluginRoot, enabled: true },
              install: { installPath: sample.pluginRoot },
            }),
            stderr: '',
          };
        throw new Error(`unexpected command: ${command}`);
      },
    };
    const observation = queryOpenClawPublicConfigPluginState(sample.pluginRoot, { ...sample.options, runner });
    if (accepted)
      await expect(observation).resolves.toMatchObject({
        exactRegistration: true,
        installRecord: {
          acceptedSurface: JSON.stringify(acceptedSurface),
          acceptedSurfaceHash: record.acceptedSurfaceHash,
          ...(registrationId === undefined ? {} : { registrationId }),
        },
      });
    else await expect(observation).rejects.toThrow('foreign OpenClaw install record');
  });

  it.each(['APPLIED', 'INSTANCE_MISMATCH'] as const)('uses the original native uninstall result after a failed response (%s)', async (status) => {
    const sample = fixture();
    const operationKey = '98ed3a4f-484e-4736-8d07-e0c2a742652a';
    const expectedInstance = '6599e917-af7f-4758-b61b-bc15cecb85a1';
    let starts = 0;
    const runner: OpenClawCommandRunner = {
      run: async ({ args }) => {
        const command = args.join(' ');
        if (command === `config get channels.${OPENCLAW_PLUGIN_ID} --json`) return { exitCode: 1, stdout: '', stderr: 'Config path not found' };
        if (command === `plugins registration ${OPENCLAW_PLUGIN_ID}`) return { exitCode: 0, stdout: 'null', stderr: '' };
        if (command === `plugins uninstall-result ${operationKey}`) {
          return {
            exitCode: 0,
            stdout: JSON.stringify(starts === 0 ? null : { operationKey, expectedInstance, pluginId: OPENCLAW_PLUGIN_ID, status }),
            stderr: '',
          };
        }
        if (
          command === `plugins uninstall ${OPENCLAW_PLUGIN_ID} --keep-files --force --expected-instance ${expectedInstance} --operation-key ${operationKey}`
        ) {
          starts += 1;
          return { exitCode: 1, stdout: '', stderr: 'Gateway connection closed' };
        }
        throw new Error(`unexpected command: ${command}`);
      },
    };
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, { ...sample.options, runner });
    const retirement = owner.retireResetInstance(expectedInstance, operationKey);
    if (status === 'APPLIED') await expect(retirement).resolves.toBeUndefined();
    else await expect(retirement).rejects.toThrow('native registration instance changed');
    expect(starts).toBe(1);
  });

  it('retains a new registration when rollback observes foreign channel configuration', async () => {
    const sample = fixture();
    let channelReads = 0;
    const runner: OpenClawCommandRunner = {
      run: async (input) => {
        if (input.args.join(' ') === `config get channels.${OPENCLAW_PLUGIN_ID} --json` && ++channelReads > 1)
          return { exitCode: 0, stdout: '{"foreignSetting":true}', stderr: '' };
        return sample.options.runner.run(input);
      },
    };
    const owner = new FailingIdentityOpenClawPublicConfigPluginInstaller(sample.expectation, { ...sample.options, runner });
    let failure: unknown;
    try {
      await owner.installOrRepair();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(OpenClawPluginInstallFailed);
    const cause = (failure as Error).cause as AggregateError;
    expect(cause).toBeInstanceOf(AggregateError);
    expect(cause.errors).toHaveLength(2);
    expect((cause.errors[0] as Error).message).toContain('injected post-publication failure');
    expect((cause.errors[1] as Error).message).toContain('foreign OpenClaw channel configuration');
    expect(sample.calls).not.toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    expect((await queryOpenClawPublicConfigPluginState(sample.pluginRoot, sample.options)).installRecord).not.toBeNull();
    expect(owner.capturePluginRootState().presentFiles).toEqual([]);
    expect(existsSync(sample.expectation.installationIdPath)).toBe(false);
  });

  it.each([
    { action: 'install', channel: 'present' },
    { action: 'install', channel: 'read-failure' },
    { action: 'remove', channel: 'present' },
    { action: 'remove', channel: 'read-failure' },
  ] as const)('protects foreign channel configuration before $action ($channel)', async ({ action, channel }) => {
    const sample = fixture();
    const installed = new OpenClawPublicConfigPluginInstaller(sample.expectation, sample.options);
    if (action === 'remove') await installed.installOrRepair();
    const before = await queryOpenClawPublicConfigPluginState(sample.pluginRoot, sample.options);
    const originalFiles = installed.capturePluginRootState().presentFiles.map((path) => ({ path, content: readFileSync(path) }));
    const calls: string[][] = [];
    const runner: OpenClawCommandRunner = {
      run: async (input) => {
        calls.push([...input.args]);
        if (input.args.join(' ') === `config get channels.${OPENCLAW_PLUGIN_ID} --json`)
          return channel === 'present'
            ? { exitCode: 0, stdout: '{"foreignSetting":true}', stderr: '' }
            : { exitCode: 1, stdout: '', stderr: 'configuration unavailable' };
        return sample.options.runner.run(input);
      },
    };
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, { ...sample.options, runner });
    await expect(action === 'install' ? owner.installOrRepair() : owner.removeRegistration()).rejects.toThrow(
      channel === 'present' ? 'refusing to change foreign OpenClaw channel configuration' : 'could not establish absence',
    );
    expect(await queryOpenClawPublicConfigPluginState(sample.pluginRoot, sample.options)).toEqual(before);
    expect(owner.capturePluginRootState().presentFiles).toEqual(originalFiles.map(({ path }) => path));
    originalFiles.forEach(({ path, content }) => expect(readFileSync(path)).toEqual(content));
    expect(calls.some((args) => ['install', 'uninstall', 'enable', 'disable', 'set', 'unset'].includes(args[1]!))).toBe(false);
  });

  it.each(['allow', 'deny', 'memory', 'contextEngine'] as const)('uses public uninstall to clear policy-only %s residue', async (kind) => {
    const sample = fixture();
    const before = kind === 'allow' || kind === 'deny' ? { [kind]: ['unrelated', OPENCLAW_PLUGIN_ID] } : { slots: { [kind]: OPENCLAW_PLUGIN_ID } };
    const after = kind === 'allow' || kind === 'deny' ? { [kind]: ['unrelated'] } : { slots: { [kind]: kind === 'memory' ? 'memory-core' : 'legacy' } };
    let removed = false;
    const calls: string[] = [];
    const runner: OpenClawCommandRunner = {
      run: async (input) => {
        const command = input.args.join(' ');
        calls.push(command);
        if (command === 'config get plugins --json') return { exitCode: 0, stderr: '', stdout: JSON.stringify(removed ? after : before) };
        if (command === `plugins uninstall ${OPENCLAW_PLUGIN_ID} --force`) {
          removed = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (command === 'plugins registry --json') return sample.options.runner.run(input);
        throw new Error(`unexpected command: ${command}`);
      },
    };
    const options = { ...sample.options, runner };
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, options);
    await expect(owner.removeRegistration()).resolves.toBeUndefined();
    expect(calls.filter((command) => command === `plugins uninstall ${OPENCLAW_PLUGIN_ID} --force`)).toHaveLength(1);
    expect(await owner.residue()).toEqual([]);
    const restored = await queryOpenClawPublicConfigPluginState(sample.pluginRoot, options);
    if (kind === 'allow' || kind === 'deny') expect(restored.pluginPolicy[kind]).toEqual(['unrelated']);
    else expect(restored.pluginPolicy.slots?.[kind]).toBe(kind === 'memory' ? 'memory-core' : 'legacy');
  });

  it.each([
    { key: 'memory', value: OPENCLAW_PLUGIN_ID, owned: true },
    { key: 'contextEngine', value: OPENCLAW_PLUGIN_ID, owned: true },
    { key: 'memory', value: 'memory-core', owned: false },
    { key: 'contextEngine', value: 'legacy', owned: false },
  ] as const)('classifies slot-only reference $key=$value without changing it', async ({ key, value, owned }) => {
    const sample = fixture();
    const slots = { [key]: value };
    const runner: OpenClawCommandRunner = {
      run: async (input) => (input.args[0] === 'config' ? { exitCode: 0, stderr: '', stdout: JSON.stringify({ slots }) } : sample.options.runner.run(input)),
    };
    const options = { ...sample.options, runner };
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, options);
    expect((await queryOpenClawPublicConfigPluginState(sample.pluginRoot, options)).pluginPolicy.slots).toEqual(slots);
    expect(await owner.queryRegistrationCleanupState()).toBe(owned ? 'PARTIAL_CONFLICT' : 'ABSENT');
    expect(await owner.residue()).toEqual(owned ? [`plugins.slots.${key}`] : []);
    expect(sample.calls.every((args) => args[1] === 'registry')).toBe(true);
  });

  it.each(['allow', 'deny'] as const)('retains policy-only %s references as cleanup residue', async (key) => {
    const sample = fixture();
    const policy = { [key]: ['unrelated', OPENCLAW_PLUGIN_ID, OPENCLAW_PLUGIN_ID] };
    const runner: OpenClawCommandRunner = {
      run: async (input) => (input.args[0] === 'config' ? { exitCode: 0, stderr: '', stdout: JSON.stringify(policy) } : sample.options.runner.run(input)),
    };
    const options = { ...sample.options, runner };
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, options);
    const before = await queryOpenClawPublicConfigPluginState(sample.pluginRoot, options);
    expect(before.pluginPolicy[key]).toEqual(policy[key]);
    expect(before.pluginPolicy[key === 'allow' ? 'deny' : 'allow']).toBeNull();
    expect(await owner.queryRegistrationCleanupState()).toBe('PARTIAL_CONFLICT');
    expect(await owner.residue()).toEqual([`plugins.${key}:${OPENCLAW_PLUGIN_ID}`]);
    expect(sample.calls.every((args) => args[1] === 'registry')).toBe(true);
  });

  it('preserves globally disabled plugin policy without public installation mutations', async () => {
    const sample = fixture();
    const calls: string[] = [];
    const policy = { enabled: false, allow: ['unrelated'], deny: [] };
    const runner: OpenClawCommandRunner = {
      run: async (input) => {
        calls.push(input.args.join(' '));
        if (input.args[0] === 'config') return { exitCode: 0, stderr: '', stdout: JSON.stringify(policy) };
        return sample.options.runner.run(input);
      },
    };
    const options = { ...sample.options, runner };
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, options);
    const before = await queryOpenClawPublicConfigPluginState(sample.pluginRoot, options);
    await expect(owner.installOrRepair()).rejects.toThrow('OpenClaw plugins are globally disabled');
    expect(await queryOpenClawPublicConfigPluginState(sample.pluginRoot, options)).toEqual(before);
    expect(owner.capturePluginRootState().presentFiles).toEqual([]);
    expect(existsSync(sample.expectation.installationIdPath)).toBe(false);
    expect(calls.every((command) => command === 'config get plugins --json' || command === 'plugins registry --json')).toBe(true);
  });

  it.each(['absent', 'database', 'directory', 'wal', 'shm', 'journal', 'legacy', 'unbound'] as const)(
    'requires storage absence before accepting a missing registry (%s)',
    async (kind) => {
      const sample = fixture();
      const stateRoot = join(sample.root, 'isolated-openclaw');
      const database = join(stateRoot, 'state', 'openclaw.sqlite');
      const retainedPath =
        kind === 'legacy'
          ? join(stateRoot, 'plugins', 'installs.json')
          : kind === 'wal' || kind === 'shm' || kind === 'journal'
            ? `${database}-${kind}`
            : database;
      if (kind !== 'absent' && kind !== 'unbound') {
        mkdirSync(join(retainedPath, '..'), { recursive: true });
        if (kind === 'directory') mkdirSync(retainedPath);
        else writeFileSync(retainedPath, 'unreadable registry fixture');
      }
      const calls: string[] = [];
      const runner: OpenClawCommandRunner = {
        run: async ({ args }) => {
          const command = args.join(' ');
          calls.push(command);
          if (command === 'config get plugins --json') return { exitCode: 1, stdout: '', stderr: 'Config path not found' };
          if (command === 'plugins registry --json') return { exitCode: 0, stdout: JSON.stringify({ state: 'missing', persisted: null }), stderr: '' };
          throw new Error(`unexpected mutation: ${command}`);
        },
      };
      const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, {
        ...sample.options,
        runner,
        environment: kind === 'unbound' ? {} : { OPENCLAW_STATE_DIR: stateRoot },
      });
      if (kind === 'absent') {
        expect(await owner.queryRegistrationCleanupState()).toBe('ABSENT');
        expect(existsSync(stateRoot)).toBe(false);
      } else {
        const error =
          kind === 'unbound'
            ? 'explicit absolute state directory'
            : kind === 'database'
              ? 'not a database'
              : kind === 'directory'
                ? 'not a regular database file'
                : 'cannot prove absence';
        await expect(owner.queryRegistrationCleanupState()).rejects.toThrow(error);
        if (kind !== 'unbound' && kind !== 'directory') expect(readFileSync(retainedPath, 'utf8')).toBe('unreadable registry fixture');
        if (kind === 'directory') expect(existsSync(retainedPath)).toBe(true);
      }
      expect(calls).toEqual(['config get plugins --json', 'plugins registry --json']);
    },
  );

  it.each([
    [1, 'empty-index'],
    [1, 'retained-row'],
    [1, 'missing-table'],
    [2, 'unknown-schema'],
    [36, 'empty-index'],
    [36, 'retained-row'],
    [36, 'missing-table'],
  ] as const)('distinguishes an absent OpenClaw schema %i index row (%s)', async (schemaVersion, kind) => {
    const sample = fixture();
    const stateRoot = join(sample.root, 'isolated-openclaw');
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
    const databasePath = join(stateRoot, 'state', 'openclaw.sqlite');
    const writer = new Database(databasePath);
    try {
      writer.pragma(`user_version = ${schemaVersion}`);
      if (schemaVersion === 36 && kind !== 'missing-table') {
        writer.exec('CREATE TABLE config_machine_state (state_key TEXT NOT NULL PRIMARY KEY, value_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL) STRICT');
        if (kind === 'retained-row') writer.prepare('INSERT INTO config_machine_state VALUES (?, ?, ?)').run('plugins.installedIndex', 'invalid-json', 0);
        else writer.prepare('INSERT INTO config_machine_state VALUES (?, ?, ?)').run('unrelated', '{}', 0);
      }
      if (schemaVersion === 1 && kind !== 'missing-table') {
        writer.exec('CREATE TABLE installed_plugin_index (index_key TEXT NOT NULL PRIMARY KEY, install_records_json TEXT NOT NULL)');
        if (kind === 'retained-row') writer.prepare('INSERT INTO installed_plugin_index VALUES (?, ?)').run('installed-plugin-index', 'invalid-json');
      }
    } finally {
      writer.close();
    }
    const originalBytes = readFileSync(databasePath);
    const calls: string[] = [];
    const runner: OpenClawCommandRunner = {
      run: async ({ args }) => {
        const command = args.join(' ');
        calls.push(command);
        if (command === 'config get plugins --json') return { exitCode: 1, stdout: '', stderr: 'Config path not found' };
        if (command === 'plugins registry --json') return { exitCode: 0, stderr: '', stdout: JSON.stringify({ state: 'missing', persisted: null }) };
        throw new Error(`unexpected mutation: ${command}`);
      },
    };
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, { ...sample.options, runner, environment: { OPENCLAW_STATE_DIR: stateRoot } });
    if (kind === 'empty-index') expect(await owner.queryRegistrationCleanupState()).toBe('ABSENT');
    else
      await expect(owner.queryRegistrationCleanupState()).rejects.toThrow(
        kind === 'retained-row' ? 'index row exists' : kind === 'missing-table' ? 'no such table' : 'schema version is unsupported',
      );
    expect(readFileSync(databasePath)).toEqual(originalBytes);
    expect(calls).toEqual(['config get plugins --json', 'plugins registry --json']);
    rmSync(databasePath);
    expect(existsSync(databasePath)).toBe(false);
  });

  it('initializes a missing registry through the native CLI before installing on a newer host schema', async () => {
    const sample = fixture();
    const stateRoot = join(sample.root, 'isolated-openclaw');
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
    const databasePath = join(stateRoot, 'state', 'openclaw.sqlite');
    const writer = new Database(databasePath);
    writer.pragma('user_version = 17');
    writer.close();
    const originalBytes = readFileSync(databasePath);
    let refreshed = false;
    const calls: string[] = [];
    const runner: OpenClawCommandRunner = {
      run: async (input) => {
        const command = input.args.join(' ');
        calls.push(command);
        if (command === 'plugins registry --refresh --json') {
          refreshed = true;
          return { exitCode: 0, stdout: '{}', stderr: '' };
        }
        if (command === 'plugins registry --json' && !refreshed)
          return { exitCode: 0, stdout: JSON.stringify({ state: 'missing', persisted: null }), stderr: '' };
        return sample.options.runner.run(input);
      },
    };
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, {
      ...sample.options,
      runner,
      environment: { OPENCLAW_STATE_DIR: stateRoot },
    });

    await expect(owner.installOrRepair()).resolves.toBe(sample.expectation.installationId);
    expect(calls.filter((command) => command === 'plugins registry --refresh --json')).toHaveLength(1);
    expect(await owner.queryRegistration()).toBe(true);
    expect(readFileSync(databasePath)).toEqual(originalBytes);
  });

  it.each(Array.from({ length: 8 }, (_, mask) => mask))('preserves an existing install record while repairing file subset %i', async (mask) => {
    const sample = fixture();
    sample.retainEntry(true, false, null);
    const definitions = new OpenClawPublicConfigPluginInstaller(sample.expectation, sample.options).pluginRootDefinition().files;
    mkdirSync(sample.pluginRoot, { recursive: true });
    definitions.forEach(({ path, content }, index) => {
      if (mask & (1 << index)) writeFileSync(path, content);
    });
    const record = {
      source: 'path',
      sourcePath: sample.pluginRoot,
      installPath: sample.pluginRoot,
      version: '1.0.0',
      installedAt: '2026-09-01T00:00:00.000Z',
    };
    const commands: string[] = [];
    const runner: OpenClawCommandRunner = {
      run: async (input) => {
        const command = input.args.join(' ');
        commands.push(command);
        if (input.args[1] === 'registry')
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              state: 'fresh',
              persisted: { installRecords: { [OPENCLAW_PLUGIN_ID]: record } },
            }),
          };
        if (input.args[1] === 'inspect' && definitions.some(({ path }) => !existsSync(path)))
          return { exitCode: 1, stdout: '', stderr: `Plugin not found: ${OPENCLAW_PLUGIN_ID}` };
        if (input.args[1] === 'install' || input.args[1] === 'uninstall') throw new Error('existing record must not be replaced or removed');
        return sample.options.runner.run(input);
      },
    };
    const options = { ...sample.options, runner };
    const before = await queryOpenClawPublicConfigPluginState(sample.pluginRoot, options);
    const failing = new FailingIdentityOpenClawPublicConfigPluginInstaller(sample.expectation, options);
    await expect(failing.installOrRepair()).rejects.toThrow('injected post-publication failure');
    expect(await queryOpenClawPublicConfigPluginState(sample.pluginRoot, options)).toEqual(before);
    definitions.forEach(({ path, content }, index) => {
      expect(existsSync(path)).toBe(Boolean(mask & (1 << index)));
      if (mask & (1 << index)) expect(readFileSync(path, 'utf8')).toBe(content);
    });
    expect(existsSync(sample.expectation.installationIdPath)).toBe(false);
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, options);
    await owner.installOrRepair();
    expect((await queryOpenClawPublicConfigPluginState(sample.pluginRoot, options)).installRecord).toEqual(record);
    expect(await owner.queryRegistration()).toBe(true);
    expect(commands).toContain(`plugins enable ${OPENCLAW_PLUGIN_ID}`);
    expect(commands.some((command) => command.startsWith('plugins install ') || command.startsWith('plugins uninstall '))).toBe(false);
  });

  it.each(['fresh', 'stale'] as const)('cleans an orphan install record from a %s registry when config and discovery are absent', async (registryState) => {
    const sample = fixture();
    const original = {
      source: 'path',
      sourcePath: sample.pluginRoot,
      installPath: sample.pluginRoot,
      version: '1.0.0',
      installedAt: '2026-09-01T00:00:00.000Z',
    };
    let retained = true;
    const calls: string[] = [];
    const runner: OpenClawCommandRunner = {
      run: async ({ args }) => {
        const command = args.join(' ');
        calls.push(command);
        if (command === 'config get plugins --json') return { exitCode: 1, stdout: '', stderr: 'Config path not found' };
        if (command === `config get channels.${OPENCLAW_PLUGIN_ID} --json`) return { exitCode: 1, stdout: '', stderr: 'Config path not found' };
        if (command === 'plugins registry --json')
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              state: registryState,
              persisted: { installRecords: retained ? { [OPENCLAW_PLUGIN_ID]: original } : {} },
            }),
          };
        if (command === `plugins inspect ${OPENCLAW_PLUGIN_ID} --json`) return { exitCode: 1, stdout: '', stderr: `Plugin not found: ${OPENCLAW_PLUGIN_ID}` };
        if (command === `plugins uninstall ${OPENCLAW_PLUGIN_ID} --force`) {
          retained = false;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        throw new Error(`unexpected command: ${command}`);
      },
    };
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, { ...sample.options, runner });
    const observed = await queryOpenClawPublicConfigPluginState(sample.pluginRoot, { runner });
    expect(observed.installRecord).toEqual(original);
    expect(observed.registered).toBe(false);
    expect(await owner.queryRegistrationCleanupState()).toBe('PARTIAL_CONFLICT');
    expect(await owner.residue()).toEqual([`install-record:${OPENCLAW_PLUGIN_ID}`]);
    await expect(owner.removeRegistration()).resolves.toBeUndefined();
    expect(calls.filter((command) => command === `plugins uninstall ${OPENCLAW_PLUGIN_ID} --force`)).toHaveLength(1);
    expect(await owner.residue()).toEqual([]);
  });

  it.each(['malformed', 'foreign-source', 'foreign-root'] as const)('refuses %s registry records before cleanup can mutate', async (kind) => {
    const sample = fixture();
    const record = {
      source: kind === 'foreign-source' ? 'npm' : 'path',
      sourcePath: sample.pluginRoot,
      installPath: kind === 'foreign-root' ? join(sample.root, 'foreign') : sample.pluginRoot,
    };
    const calls: string[] = [];
    const runner: OpenClawCommandRunner = {
      run: async ({ args }) => {
        const command = args.join(' ');
        calls.push(command);
        if (command === 'config get plugins --json') return { exitCode: 1, stdout: '', stderr: 'Config path not found' };
        if (command === 'plugins registry --json')
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              state: 'fresh',
              persisted: kind === 'malformed' ? {} : { installRecords: { [OPENCLAW_PLUGIN_ID]: record } },
            }),
          };
        throw new Error(`unexpected mutation: ${command}`);
      },
    };
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, { ...sample.options, runner });
    await expect(owner.removeRegistration()).rejects.toThrow(kind === 'malformed' ? 'install records are invalid' : 'foreign OpenClaw install record');
    expect(calls).toEqual(['config get plugins --json', 'plugins registry --json']);
  });

  it.each([
    ['absent', false],
    ['owned-path', true],
    ['unrelated-path', false],
    ['empty-entry', true],
    ['disabled-entry', true],
    ['enabled-entry', true],
    ['empty-hooks', true],
    ['one-hook', true],
  ] as const)('retains configuration residue when inspect reports no plugin (%s)', async (kind, present) => {
    const sample = fixture();
    const entry =
      kind === 'empty-entry'
        ? {}
        : kind === 'disabled-entry'
          ? { enabled: false }
          : kind === 'enabled-entry'
            ? { enabled: true }
            : kind === 'empty-hooks'
              ? { hooks: {} }
              : kind === 'one-hook'
                ? { hooks: { allowConversationAccess: true } }
                : undefined;
    const config = {
      load: { paths: kind === 'owned-path' ? [sample.pluginRoot] : kind === 'unrelated-path' ? [join(sample.root, 'unrelated')] : [] },
      entries: entry === undefined ? {} : { [OPENCLAW_PLUGIN_ID]: entry },
    };
    const calls: string[] = [];
    const runner: OpenClawCommandRunner = {
      run: async ({ args }) => {
        const command = args.join(' ');
        calls.push(command);
        if (command === 'config get plugins --json') return { exitCode: 0, stdout: JSON.stringify(config), stderr: '' };
        if (command === 'plugins registry --json')
          return { exitCode: 0, stdout: JSON.stringify({ state: 'fresh', persisted: { installRecords: {} } }), stderr: '' };
        if (command === `plugins inspect ${OPENCLAW_PLUGIN_ID} --json`) return { exitCode: 1, stdout: '', stderr: `Plugin not found: ${OPENCLAW_PLUGIN_ID}` };
        throw new Error(`unexpected mutation: ${command}`);
      },
    };
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, { ...sample.options, runner });
    const state = await queryOpenClawPublicConfigPluginState(sample.pluginRoot, { runner });
    expect(state.registered).toBe(false);
    expect(state.loadPaths).toEqual(config.load.paths);
    expect(state.entryPresent).toBe(entry !== undefined);
    expect(state.configuredEnabled).toBe(kind === 'disabled-entry' ? false : kind === 'enabled-entry' ? true : null);
    expect(await owner.queryRegistration()).toBe(false);
    expect(await owner.queryRegistrationCleanupState()).toBe(present ? 'PARTIAL_CONFLICT' : 'ABSENT');
    expect((await owner.residue()).length > 0).toBe(present);
    expect(
      calls.every(
        (command) =>
          command === 'config get plugins --json' || command === 'plugins registry --json' || command === `plugins inspect ${OPENCLAW_PLUGIN_ID} --json`,
      ),
    ).toBe(true);
  });

  it('uses the public linked install and removes its registration and exact owned file group together', async () => {
    const { installer, pluginRoot, calls } = fixture();
    await expect(installer.installOrRepair()).resolves.toBe('3d788285-9e22-4c51-a87e-86a063d06e3b');
    expect(calls).toContainEqual(['plugins', 'install', '--accept-capabilities', '--force', '--link', pluginRoot]);
    expect(calls).toContainEqual(['config', 'set', 'plugins.entries.sapilume-openclaw.hooks.allowConversationAccess', 'true', '--strict-json']);
    await expect(installer.residue()).resolves.toHaveLength(9);
    await installer.uninstall();
    expect(calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks.allowConversationAccess']);
    expect(calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks.allowPromptInjection']);
    expect(calls).toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    expect(calls).toContainEqual(['config', 'unset', `plugins.entries.${OPENCLAW_PLUGIN_ID}`]);
    await expect(installer.residue()).resolves.toEqual([]);
    expect(existsSync(join(pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(false);
  });

  it.each(['allow', 'deny', 'paths', 'memory', 'contextEngine'] as const)(
    'restores owned %s registration metadata and refuses foreign changes',
    async (key) => {
      const sample = fixture();
      sample.installer.applyPluginRoot();
      sample.retainEntry(false, false, null);
      const foreign = key === 'paths' ? join(sample.root, 'other-plugin') : 'other-plugin';
      const savedValue: string | string[] =
        key === 'paths' ? [foreign, sample.pluginRoot] : key === 'allow' || key === 'deny' ? [foreign, OPENCLAW_PLUGIN_ID] : OPENCLAW_PLUGIN_ID;
      let value: string | string[] = savedValue;
      const path = key === 'paths' ? 'plugins.load.paths' : key === 'allow' || key === 'deny' ? `plugins.${key}` : `plugins.slots.${key}`;
      const writes: string[][] = [];
      const runner: OpenClawCommandRunner = {
        run: async (input) => {
          if (input.args[0] === 'config' && input.args[1] === 'set' && input.args[2] === path) {
            writes.push([...input.args]);
            value = JSON.parse(input.args[3]!) as string | string[];
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          const result = await sample.options.runner.run(input);
          if (input.args.join(' ') !== 'config get plugins --json') return result;
          const config = JSON.parse(result.stdout) as Record<string, unknown>;
          if (key === 'paths') config['load'] = { paths: value };
          else if (key === 'allow' || key === 'deny') config[key] = value;
          else config['slots'] = { [key]: value };
          return { ...result, stdout: JSON.stringify(config) };
        },
      };
      const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, { ...sample.options, runner });
      const saved = JSON.parse(JSON.stringify(await owner.captureRegistrationState()));
      value = Array.isArray(savedValue) ? [foreign] : key === 'memory' ? 'memory-core' : 'legacy';
      await owner.restoreRegistrationState(saved);
      expect(value).toEqual(savedValue);
      expect(writes).toEqual([['config', 'set', path, JSON.stringify(savedValue), '--strict-json']]);
      await owner.restoreRegistrationState(saved);
      expect(writes).toHaveLength(1);
      value = Array.isArray(savedValue) ? ['foreign-changed'] : 'foreign-changed';
      await expect(owner.restoreRegistrationState(saved)).rejects.toThrow('foreign OpenClaw');
      expect(writes).toHaveLength(1);
    },
  );

  it('restores serialized registration state through a public-config owner', async () => {
    const sample = fixture();
    const owner = new OpenClawPublicConfigPluginInstaller(sample.expectation, sample.options);
    owner.applyPluginRoot();
    sample.retainEntry(true, false, { allowConversationAccess: true });
    const before = await owner.captureRegistrationState();
    const saved = JSON.parse(JSON.stringify(before));
    await owner.applyRegistration();
    expect(await owner.queryRegistration()).toBe(true);
    const resumed = new OpenClawPublicConfigPluginInstaller(sample.expectation, sample.options);
    await resumed.restoreRegistrationState(saved);
    expect(await resumed.captureRegistrationState()).toEqual(before);
    await resumed.restoreRegistrationState(saved);
    expect(await resumed.captureRegistrationState()).toEqual(before);
    const count = sample.calls.length;
    await expect(resumed.restoreRegistrationState({ ...saved, schema: 'INVALID' })).rejects.toThrow();
    expect(sample.calls).toHaveLength(count);
  });

  it('preflights native identity before public effects and preserves pre-existing publication during rollback', async () => {
    const foreign = fixture();
    mkdirSync(foreign.pluginRoot, { recursive: true });
    writeFileSync(foreign.expectation.installationIdPath, '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90\n');
    await expect(new OpenClawPublicConfigPluginInstaller(foreign.expectation, foreign.options).installOrRepair()).rejects.toBeInstanceOf(
      OpenClawPluginInstallFailed,
    );
    expect(foreign.calls).toEqual([]);
    expect(existsSync(join(foreign.pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(false);

    const failed = fixture();
    const failedInstaller = new FailingIdentityOpenClawPublicConfigPluginInstaller(failed.expectation, failed.options);
    await expect(failedInstaller.installOrRepair()).rejects.toBeInstanceOf(OpenClawPluginInstallFailed);
    expect(await failedInstaller.residue()).toEqual([]);
    expect(failed.calls).toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);

    const retained = fixture();
    await retained.installer.installOrRepair();
    retained.installer.removeInstallationIdentity();
    const beforeRetryCalls = retained.calls.length;
    await expect(new FailingIdentityOpenClawPublicConfigPluginInstaller(retained.expectation, retained.options).installOrRepair()).rejects.toBeInstanceOf(
      OpenClawPluginInstallFailed,
    );
    expect(existsSync(join(retained.pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(true);
    expect(await retained.installer.queryRegistration()).toBe(true);
    expect(retained.currentHooks()).toEqual({ allowConversationAccess: true, allowPromptInjection: true });
    expect(retained.calls.slice(beforeRetryCalls)).not.toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
  });

  it.each([false, true].flatMap((registered) => [null, false, true].flatMap((enabled) => [-1, 0, 1, 2, 3].map((mask) => ({ registered, enabled, mask })))))(
    'restores the preexisting entry after a failed public-config repair ($registered, $enabled, $mask)',
    async ({ registered, enabled, mask }) => {
      const sample = fixture();
      sample.installer.applyPluginRoot();
      const hooks =
        mask === -1
          ? null
          : {
              ...((mask & 1) !== 0 ? { allowConversationAccess: true } : {}),
              ...((mask & 2) !== 0 ? { allowPromptInjection: true } : {}),
            };
      sample.retainEntry(registered, enabled, hooks);
      const before = await queryOpenClawPublicConfigPluginState(sample.pluginRoot, sample.options);
      const files = sample.installer.pluginRootDefinition().files;
      const failed = new FailingIdentityOpenClawPublicConfigPluginInstaller(sample.expectation, sample.options);
      await expect(failed.installOrRepair()).rejects.toThrow('injected post-publication failure');
      expect(await queryOpenClawPublicConfigPluginState(sample.pluginRoot, sample.options)).toEqual(before);
      expect(sample.currentHooks()).toEqual(hooks);
      expect(files.map(({ path }) => readFileSync(path, 'utf8'))).toEqual(files.map(({ content }) => content));
      expect(sample.installer.queryInstallationIdentity()).toBe(false);
      expect(sample.calls.some((args) => args[0] === 'plugins' && args[1] === 'uninstall')).toBe(!registered);
    },
  );

  it('preserves both failures and restores files when the native entry rollback is ignored', async () => {
    const sample = fixture();
    const primary = new Error('failure after identity publication');
    const files = sample.installer.pluginRootDefinition().files;
    mkdirSync(sample.pluginRoot, { recursive: true });
    writeFileSync(files[0]!.path, files[0]!.content);
    sample.retainEntry(false, false, { allowConversationAccess: true });
    class FailedInstall extends OpenClawPublicConfigPluginInstaller {
      override applyInstallationIdentity(): void {
        super.applyInstallationIdentity();
        expect(this.queryInstallationIdentity()).toBe(true);
        sample.ignoreConfigSets();
        throw primary;
      }
    }
    const installer = new FailedInstall(sample.expectation, sample.options);
    let failure: unknown;
    try {
      await installer.installOrRepair();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(OpenClawPluginInstallFailed);
    const cause = (failure as OpenClawPluginInstallFailed).cause;
    expect(cause).toBeInstanceOf(AggregateError);
    expect((cause as AggregateError).errors).toHaveLength(2);
    expect((cause as AggregateError).errors[0]).toBe(primary);
    expect((cause as AggregateError).errors[1]).toBeInstanceOf(OpenClawPluginInstallFailed);
    expect(((cause as AggregateError).errors[1] as Error).message).toContain('publication rollback did not restore its preflight state');
    expect(sample.calls).toContainEqual([
      'config',
      'set',
      `plugins.entries.${OPENCLAW_PLUGIN_ID}`,
      JSON.stringify({ enabled: false, hooks: { allowConversationAccess: true } }),
      '--strict-json',
    ]);
    expect(files.map(({ path }) => existsSync(path))).toEqual([true, false, false]);
    expect(readFileSync(files[0]!.path, 'utf8')).toBe(files[0]!.content);
    expect(installer.queryInstallationIdentity()).toBe(false);
    expect(await queryOpenClawPublicConfigPluginState(sample.pluginRoot, sample.options)).toMatchObject({
      entryPresent: true,
      configuredEnabled: false,
      hooks: null,
    });
  });

  it('refuses a foreign owned-file group instead of overwriting it or leaving a compatibility path', async () => {
    const { installer, pluginRoot } = fixture();
    mkdirSync(pluginRoot, { recursive: true });
    writeFileSync(join(pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME), 'foreign plugin');
    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(OpenClawPluginInstallFailed);
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7])('repairs public-config owned file subset %i and restores it after a later failure', async (mask) => {
    const sample = fixture();
    const files = sample.installer.pluginRootDefinition().files;
    mkdirSync(sample.pluginRoot, { recursive: true });
    for (const [index, file] of files.entries()) {
      if ((mask & (1 << index)) !== 0) writeFileSync(file.path, file.content);
    }
    const before = files.map(({ path }) => (existsSync(path) ? readFileSync(path, 'utf8') : null));
    const failed = new FailingIdentityOpenClawPublicConfigPluginInstaller(sample.expectation, sample.options);
    await expect(failed.installOrRepair()).rejects.toThrow('injected post-publication failure');
    expect(files.map(({ path }) => (existsSync(path) ? readFileSync(path, 'utf8') : null))).toEqual(before);
    expect(sample.installer.queryInstallationIdentity()).toBe(false);
    expect(await sample.installer.queryRegistration()).toBe(false);
    expect(sample.currentHooks()).toBeNull();

    await expect(sample.installer.installOrRepair()).resolves.toBe(sample.expectation.installationId);
    expect(files.map(({ path }) => readFileSync(path, 'utf8'))).toEqual(files.map(({ content }) => content));
    expect(sample.installer.queryInstallationIdentity()).toBe(true);
    await sample.installer.uninstall();
    await expect(sample.installer.residue()).resolves.toEqual([]);
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7])('cleans public-config owned residue subset %i without requiring a complete file group', async (mask) => {
    const sample = fixture();
    const files = sample.installer.pluginRootDefinition().files;
    sample.installer.applyPluginRoot();
    for (const [index, file] of files.entries()) {
      if ((mask & (1 << index)) === 0) rmSync(file.path);
    }
    await sample.installer.uninstall();
    expect(files.map(({ path }) => existsSync(path))).toEqual([false, false, false]);
    await expect(sample.installer.residue()).resolves.toEqual([]);
  });

  it.each([0, 1, 2])('preserves all files when public-config file %i has foreign bytes', async (foreignIndex) => {
    const sample = fixture();
    const files = sample.installer.pluginRootDefinition().files;
    sample.installer.applyPluginRoot();
    writeFileSync(files[foreignIndex]!.path, 'foreign content');
    const before = files.map(({ path }) => readFileSync(path, 'utf8'));
    await expect(sample.installer.installOrRepair()).rejects.toThrow('not Sapilume-owned');
    await expect(sample.installer.uninstall()).rejects.toThrow('not Sapilume-owned');
    expect(files.map(({ path }) => readFileSync(path, 'utf8'))).toEqual(before);
    expect(sample.calls).toEqual([]);
  });

  it('keeps strict root completeness while the public-config owner exposes the exact owned subset', () => {
    const sample = fixture();
    const rootOwner = new OpenClawPluginRootInstaller(sample.expectation);
    rootOwner.applyPluginRoot();
    const files = rootOwner.pluginRootDefinition().files;
    rmSync(files[1]!.path);
    expect(() => rootOwner.queryPluginRoot()).toThrow('plugin root differs');
    expect(() => rootOwner.capturePluginRootState()).not.toThrow();
    expect(sample.installer.queryPluginRoot()).toBe(false);
    expect(files.map(({ path }) => existsSync(path))).toEqual([true, false, true]);
  });

  it('does not rewrite the original file snapshot after drift during the public-config registration observation', async () => {
    const sample = fixture();
    sample.installer.applyPluginRoot();
    const files = sample.installer.pluginRootDefinition().files;
    const runner: OpenClawCommandRunner = {
      run: async (request) => {
        const result = await sample.options.runner.run(request);
        if (request.args.join(' ') === 'config get plugins --json') rmSync(files[0]!.path);
        return result;
      },
    };
    const installer = new OpenClawPublicConfigPluginInstaller(sample.expectation, { ...sample.options, runner });
    await expect(installer.installOrRepair()).rejects.toThrow('plugin root changed after installation preflight');
    expect(files.map(({ path }) => existsSync(path))).toEqual([false, true, true]);
    expect(sample.calls).toEqual([
      ['config', 'get', 'plugins', '--json'],
      ['plugins', 'registry', '--json'],
    ]);
    expect(existsSync(sample.expectation.installationIdPath)).toBe(false);
  });

  it('rejects an invalid or foreign file-state reference before restoring public-config files', () => {
    const sample = fixture();
    const owner = new OpenClawPluginRootInstaller(sample.expectation);
    owner.applyPluginRoot();
    const state = owner.capturePluginRootState();
    for (const invalidState of [null, [], false, {}, { schema: state.schema, presentFiles: null }]) {
      expect(() => owner.restorePluginRootState(invalidState)).toThrow('not bound to the owned file set');
      expect(owner.capturePluginRootState()).toEqual(state);
    }
    owner.restorePluginRootState({ presentFiles: state.presentFiles, schema: state.schema });
    expect(owner.capturePluginRootState()).toEqual(state);
    for (const presentFiles of [[...state.presentFiles].reverse(), [...state.presentFiles, state.presentFiles[0]!], [join(sample.root, 'foreign-file')]]) {
      expect(() => owner.restorePluginRootState({ ...state, presentFiles })).toThrow('not bound to the owned file set');
      expect(owner.capturePluginRootState()).toEqual(state);
    }
  });

  it('resumes an interrupted public hook registration without rewriting the completed hook', async () => {
    const { installer, calls, retainOnlyConversationHook } = fixture();
    retainOnlyConversationHook();
    await expect(installer.installOrRepair()).resolves.toBe('3d788285-9e22-4c51-a87e-86a063d06e3b');
    expect(calls).not.toContainEqual(['config', 'set', 'plugins.entries.sapilume-openclaw.hooks.allowConversationAccess', 'true', '--strict-json']);
    expect(calls).toContainEqual(['config', 'set', 'plugins.entries.sapilume-openclaw.hooks.allowPromptInjection', 'true', '--strict-json']);
  });

  it('reuses one complete public observation when an installation is already exact', async () => {
    const { installer, calls } = fixture();
    await installer.installOrRepair();
    const firstRepairCalls = calls.length;
    await installer.installOrRepair();
    expect(calls.slice(firstRepairCalls)).toEqual([
      ['config', 'get', 'plugins', '--json'],
      ['plugins', 'registry', '--json'],
      ['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json'],
    ]);
  });

  it('rejects a successful config set that OpenClaw does not persist', async () => {
    const { installer, ignoreConfigSets } = fixture();
    ignoreConfigSets();
    await expect(installer.installOrRepair()).rejects.toThrow('required OpenClaw hooks are not enabled');
  });

  it('reports an installed plugin as unconfigured when a required hook is later removed', async () => {
    const { installer, probe, retainOnlyConversationHook } = fixture();
    await installer.installOrRepair();
    retainOnlyConversationHook();
    await expect(installer.queryRegistration()).resolves.toBe(false);
    await expect(probe.probeOpenClawPlugin()).resolves.toEqual({
      configured: false,
      definitionDigest: null,
      error: 'required OpenClaw hooks are not enabled',
    });
  });

  it('keeps owned files after an ignored config unset and converges when uninstall is retried', async () => {
    const { installer, pluginRoot, ignoreConfigUnsets, persistConfigUnsets } = fixture();
    await installer.installOrRepair();
    ignoreConfigUnsets();
    await expect(installer.uninstall()).rejects.toThrow('OpenClaw retained its Sapilume hooks after removal');
    expect(existsSync(join(pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(true);
    expect(await installer.residue()).toHaveLength(9);

    persistConfigUnsets();
    await installer.uninstall();
    await expect(installer.residue()).resolves.toEqual([]);
    expect(existsSync(join(pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(false);
  });

  it('preserves a user hook key inserted after query and rejects the stale uninstall', async () => {
    const { installer, beforeNextConfigMutation, currentHooks } = fixture();
    await installer.installOrRepair();
    beforeNextConfigMutation(() => {
      currentHooks()!['userConcurrentSetting'] = 'preserve';
    });

    await expect(installer.uninstall()).rejects.toThrow('refusing to replace or remove foreign OpenClaw settings');
    expect(currentHooks()).toEqual({ userConcurrentSetting: 'preserve' });
  });

  it('removes owned hooks even when registration and local files are already absent', async () => {
    const { installer, calls, retainHooksWithoutRegistration } = fixture();
    retainHooksWithoutRegistration();
    await expect(installer.residue()).resolves.toEqual(['plugins.entries.sapilume-openclaw', 'plugins.entries.sapilume-openclaw.hooks']);
    await installer.uninstall();
    expect(calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks.allowConversationAccess']);
    expect(calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks.allowPromptInjection']);
    expect(calls).toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    await expect(installer.residue()).resolves.toEqual([]);
  });

  it('removes an observed empty hooks object and its unregistered entry', async () => {
    const { installer, calls, retainEmptyHooks } = fixture();
    retainEmptyHooks();
    expect(await installer.queryRegistrationCleanupState()).toBe('PARTIAL_CONFLICT');
    await expect(installer.removeRegistration()).resolves.toBeUndefined();
    expect(calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks']);
    expect(calls).toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    expect(await installer.queryRegistrationCleanupState()).toBe('ABSENT');
  });

  it('removes an exact public registration even when a prior interrupted cleanup already removed its whole local file group', async () => {
    const { installer, calls, registerWithoutFiles } = fixture();
    registerWithoutFiles();
    await installer.uninstall();
    expect(calls).toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    await expect(installer.residue()).resolves.toEqual([]);
  });

  it('refuses a foreign registration instead of treating public hook settings as owned residue', async () => {
    const { installer, registerForeign } = fixture();
    registerForeign();
    await expect(installer.uninstall()).rejects.toThrow('refusing to remove an unverified OpenClaw registration');
  });

  it('does not report ready or uninstall when an older same-ID root wins before the expected path', async () => {
    const { installer, calls, selectBeforeExpectedRoot } = fixture();
    selectBeforeExpectedRoot();

    await expect(installer.queryRegistration()).resolves.toBe(false);
    await expect(installer.uninstall()).rejects.toThrow('refusing to remove an unverified OpenClaw registration');
    expect(calls).not.toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
  });
});

describe('OpenClaw public-config selected-root observation', () => {
  it.each(['missing', 'empty', 'invalid-null'] as const)('distinguishes %s load paths before preparing a native prestate', async (kind) => {
    const sample = fixture();
    const runner: OpenClawCommandRunner = {
      run: async (input) => {
        if (input.args[0] === 'config')
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              load: kind === 'missing' ? {} : { paths: kind === 'empty' ? [] : null },
            }),
          };
        return sample.options.runner.run(input);
      },
    };
    if (kind === 'invalid-null') await expect(queryOpenClawPublicConfigPluginState(sample.pluginRoot, { runner })).rejects.toThrow('invalid JSON');
    else expect((await queryOpenClawPublicConfigPluginState(sample.pluginRoot, { runner })).loadPaths).toEqual(kind === 'missing' ? null : []);
    expect(sample.calls.every((args) => args[1] === 'registry')).toBe(true);
  });

  function runnerFor(paths: readonly string[], selectedRoot: string | null): OpenClawCommandRunner {
    return {
      run: async ({ args }) => {
        if (args[0] === 'plugins' && args[1] === 'registry')
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({ state: 'fresh', persisted: { installRecords: {} } }),
          };
        if (args[0] === 'config')
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              load: { paths },
              entries: {
                [OPENCLAW_PLUGIN_ID]: {
                  enabled: true,
                  hooks: { allowConversationAccess: true, allowPromptInjection: true },
                },
              },
            }),
            stderr: '',
          };
        if (selectedRoot === null) return { exitCode: 1, stdout: '', stderr: `Plugin not found: ${OPENCLAW_PLUGIN_ID}` };
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            plugin: { id: OPENCLAW_PLUGIN_ID, rootDir: selectedRoot, enabled: true },
            install: { installPath: selectedRoot },
          }),
          stderr: '',
        };
      },
    };
  }

  it.each([
    { label: 'older same-ID root first', order: ['foreign', 'expected'], exact: false },
    { label: 'expected root first', order: ['expected', 'foreign'], exact: true },
    { label: 'only expected root', order: ['expected'], exact: true },
    { label: 'only foreign root', order: ['foreign'], exact: false },
  ])('matches the upstream first-config-rank selected root: $label', async ({ order, exact }) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-selected-root-'));
    roots.push(root);
    const expectedRoot = join(root, 'expected');
    const foreignRoot = join(root, 'foreign');
    const paths = order.map((candidate) => (candidate === 'expected' ? expectedRoot : foreignRoot));

    const state = await queryOpenClawPublicConfigPluginState(expectedRoot, { runner: runnerFor(paths, paths[0]!) });

    expect(state.registered).toBe(true);
    expect(state.exactRegistration).toBe(exact);
  });

  it('retains the whole path list including spelling, order and unrelated duplicates', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-path-references-'));
    roots.push(root);
    const expectedRoot = join(root, 'expected');
    const alternateSpelling = expectedRoot.toUpperCase();
    const paths = [join(root, 'foreign'), expectedRoot, alternateSpelling, join(root, 'foreign'), expectedRoot];

    const state = await queryOpenClawPublicConfigPluginState(expectedRoot, { runner: runnerFor(paths, expectedRoot) });

    expect(state.loadPaths).toEqual(paths);
  });

  it.skipIf(process.platform === 'win32')('does not fold distinct POSIX path casing into an exact registration', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-path-case-'));
    roots.push(root);
    const expectedRoot = join(root, 'expected');
    const differentlyCasedRoot = expectedRoot.toUpperCase();

    await expect(
      queryOpenClawPublicConfigPluginState(expectedRoot, { runner: runnerFor([differentlyCasedRoot], differentlyCasedRoot) }),
    ).resolves.toMatchObject({
      registered: true,
      exactRegistration: false,
    });
  });

  it('compares the inspected selected root by realpath', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-selected-realpath-'));
    roots.push(root);
    const expectedRoot = join(root, 'expected');
    const aliasRoot = join(root, 'expected-alias');
    mkdirSync(expectedRoot);
    symlinkSync(expectedRoot, aliasRoot, 'junction');

    await expect(queryOpenClawPublicConfigPluginState(expectedRoot, { runner: runnerFor([aliasRoot], aliasRoot) })).resolves.toMatchObject({
      registered: true,
      exactRegistration: true,
    });
  });

  it('does not trust the path list when inspect cannot select the plugin', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-selected-missing-'));
    roots.push(root);

    await expect(queryOpenClawPublicConfigPluginState(root, { runner: runnerFor([root], null) })).resolves.toMatchObject({
      registered: false,
      exactRegistration: false,
      enabled: false,
    });
  });

  it('propagates inspect failures instead of inferring exactness from configured paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-selected-error-'));
    roots.push(root);
    const runner = runnerFor([root], root);
    const failingRunner: OpenClawCommandRunner = {
      run: async (input) => (input.args[1] !== 'inspect' ? runner.run(input) : { exitCode: 1, stdout: '', stderr: 'inspect timed out' }),
    };

    await expect(queryOpenClawPublicConfigPluginState(root, { runner: failingRunner })).rejects.toThrow('plugin inspect failed: inspect timed out');
  });

  it('propagates an inspect timeout instead of inferring exactness from configured paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-selected-timeout-'));
    roots.push(root);
    const runner = runnerFor([root], root);
    const timingOutRunner: OpenClawCommandRunner = {
      run: async (input) => {
        if (input.args[1] !== 'inspect') return runner.run(input);
        throw new Error('inspect timed out');
      },
    };

    await expect(queryOpenClawPublicConfigPluginState(root, { runner: timingOutRunner })).rejects.toThrow('inspect timed out');
  });
});
