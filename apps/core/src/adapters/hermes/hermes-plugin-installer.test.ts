import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { hermesPluginEntrySource } from './hermes-plugin-definition.js';
import { HermesPluginInstaller, HermesPluginInstallFailed } from './hermes-plugin-installer.js';

const directories: string[] = [];
const expectation = {
  nodePath: '/opt/Sapilume/node',
  bridgeMainPath: '/opt/Sapilume/apps/hermes-connector/dist/main.js',
  dataDir: '/var/tmp/sapilume-data',
  installationIdPath: '/unused/.sapilume-installation-id',
  installationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
};
function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-hermes-installer-'));
  directories.push(value);
  return value;
}
function runner(calls: string[], initialEnabled = false) {
  let enabled = initialEnabled;
  return {
    run: async ({ args }: { readonly args: readonly string[] }) => {
      calls.push(args.join(' '));
      if (args[1] === 'list') {
        return {
          output: JSON.stringify(enabled ? [{ name: 'sapilume', status: 'enabled', version: '1.0.0', description: 'Sapilume', source: 'user' }] : []),
          error: null,
        };
      }
      if (args[1] === 'enable') enabled = true;
      if (args[1] === 'disable') enabled = false;
      return { output: 'ok', error: null };
    },
  };
}

class FailingIdentityHermesPluginInstaller extends HermesPluginInstaller {
  override applyInstallationIdentity(): void {
    super.applyInstallationIdentity();
    throw new Error('injected post-publication failure');
  }
}
afterEach(() => {
  runAllCleanups(
    'Hermes installer fixture cleanup failed',
    directories
      .splice(0)
      .reverse()
      .map((path) => () => rmSync(path, { recursive: true, force: true })),
  );
});

describe('HermesPluginInstaller', () => {
  it.skipIf(process.platform !== 'win32').each([
    [0, false],
    [0, true],
    [1, false],
    [1, true],
    [2, false],
    [2, true],
    [3, false],
    [3, true],
  ] as const)('restores serialized native prestate with a new installer (files %s, enabled %s)', async (mask, enabled) => {
    const home = directory();
    const calls: string[] = [];
    const cli = runner(calls, enabled);
    const expected = {
      ...expectation,
      nodePath: join(home, 'runtime', 'node.exe'),
      bridgeMainPath: join(home, 'bridge', 'main.js'),
      dataDir: join(home, 'data'),
      installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME),
    };
    const installer = new HermesPluginInstaller(home, expected, { runner: cli });
    mkdirSync(installer.pluginDir(), { recursive: true });
    const files = installer.pluginDefinition().files;
    for (const [index, file] of files.entries()) if ((mask & (1 << index)) !== 0) writeFileSync(file.path, file.content);
    installer.applyInstallationIdentity();
    const beforeState = await installer.capturePluginState();
    expect(beforeState).toBe(`HERMES_PLUGIN_STATE_V1:${mask}:${enabled ? 1 : 0}`);
    await installer.applyPluginDefinition();
    expect(await installer.queryPluginDefinition()).toBe(true);
    const recovered = new HermesPluginInstaller(home, expected, { runner: cli });
    await expect(recovered.restorePluginState(beforeState)).resolves.toBeUndefined();
    for (const [index, file] of files.entries()) {
      if ((mask & (1 << index)) !== 0) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
      else expect(existsSync(file.path)).toBe(false);
    }
    expect(await recovered.capturePluginState()).toBe(beforeState);
    expect(readFileSync(recovered.installationIdPath(), 'utf8')).toBe(`${expected.installationId}\n`);
    const callsBeforeInvalidState = calls.length;
    await expect(recovered.restorePluginState('HERMES_PLUGIN_STATE_V1:4:1')).rejects.toThrow('invalid native plugin prestate');
    expect(calls).toHaveLength(callsBeforeInvalidState);
  });

  it('keeps foreign rollback residue while cleaning the other created file and preserving the failure chain', async () => {
    const home = directory();
    const primary = new Error('failed after native publication');
    const calls: string[] = [];
    class FailedRepair extends HermesPluginInstaller {
      override applyInstallationIdentity(): void {
        super.applyInstallationIdentity();
        expect(existsSync(this.entryPath())).toBe(true);
        writeFileSync(this.manifestPath(), 'concurrent foreign manifest');
        throw primary;
      }
    }
    const installer = new FailedRepair(
      home,
      {
        ...expectation,
        nodePath: join(home, 'runtime', 'node.exe'),
        bridgeMainPath: join(home, 'bridge', 'main.js'),
        dataDir: join(home, 'data'),
        installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME),
      },
      { runner: runner(calls) },
    );
    let failure: unknown;
    try {
      await installer.installOrRepair();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(HermesPluginInstallFailed);
    const cause = (failure as HermesPluginInstallFailed).cause;
    expect(cause).toBeInstanceOf(AggregateError);
    expect((cause as AggregateError).errors[0]).toBe(primary);
    expect((cause as AggregateError).errors).toHaveLength(2);
    expect(readFileSync(installer.manifestPath(), 'utf8')).toBe('concurrent foreign manifest');
    expect(existsSync(installer.entryPath())).toBe(false);
    expect(existsSync(installer.installationIdPath())).toBe(false);
    expect(calls).toContain('plugins disable sapilume');
  });

  it.skipIf(process.platform !== 'win32').each([
    [1, false, false],
    [1, false, true],
    [1, true, false],
    [1, true, true],
    [2, false, false],
    [2, false, true],
    [2, true, false],
    [2, true, true],
  ] as const)('restores partial installation after a failed repair (files %s, enabled %s, identity %s)', async (mask, enabled, identityPresent) => {
    const home = directory();
    const calls: string[] = [];
    const cli = runner(calls, enabled);
    const expected = {
      ...expectation,
      nodePath: join(home, 'runtime', 'node.exe'),
      bridgeMainPath: join(home, 'bridge', 'main.js'),
      dataDir: join(home, 'data'),
      installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME),
    };
    const installer = new HermesPluginInstaller(home, expected, { runner: cli });
    mkdirSync(installer.pluginDir(), { recursive: true });
    const { files } = installer.pluginDefinition();
    for (const [index, file] of files.entries()) if ((mask & (1 << index)) !== 0) writeFileSync(file.path, file.content);
    if (identityPresent) installer.applyInstallationIdentity();
    const beforeEnabled = await cli.run({ args: ['plugins', 'list', '--enabled', '--user', '--json'] });
    const failing = new FailingIdentityHermesPluginInstaller(home, expected, { runner: cli });
    await expect(failing.installOrRepair()).rejects.toThrow('injected post-publication failure');
    for (const [index, file] of files.entries()) {
      if ((mask & (1 << index)) !== 0) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
      else expect(existsSync(file.path)).toBe(false);
    }
    expect(existsSync(installer.installationIdPath())).toBe(identityPresent);
    if (identityPresent) expect(readFileSync(installer.installationIdPath(), 'utf8')).toBe(`${expected.installationId}\n`);
    expect(await cli.run({ args: ['plugins', 'list', '--enabled', '--user', '--json'] })).toEqual(beforeEnabled);
    expect(calls.filter((call) => call === 'plugins disable sapilume')).toHaveLength(enabled ? 0 : 1);
    await expect(installer.installOrRepair()).resolves.toBe(expected.installationId);
    expect(await installer.queryPluginDefinition()).toBe(true);
    expect(installer.queryInstallationIdentity()).toBe(true);
  });

  it.skipIf(process.platform !== 'win32').each([
    [0, false],
    [0, true],
    [1, false],
    [1, true],
    [2, false],
    [2, true],
    [3, false],
    [3, true],
  ] as const)('distinguishes cleanup presence from readiness (files %s, enabled %s)', async (mask, enabled) => {
    const home = directory();
    const calls: string[] = [];
    const installer = new HermesPluginInstaller(
      home,
      {
        ...expectation,
        nodePath: join(home, 'runtime', 'node.exe'),
        bridgeMainPath: join(home, 'bridge', 'main.js'),
        dataDir: join(home, 'data'),
        installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME),
      },
      { runner: runner(calls, enabled) },
    );
    mkdirSync(installer.pluginDir(), { recursive: true });
    for (const [index, file] of installer.pluginDefinition().files.entries()) {
      if ((mask & (1 << index)) !== 0) writeFileSync(file.path, file.content);
    }
    expect(await installer.queryPluginCleanupState()).toBe(mask === 0 && !enabled ? 'ABSENT' : mask === 3 && enabled ? 'EXACT' : 'PARTIAL_CONFLICT');
    await installer.removePluginDefinition();
    expect(await installer.queryPluginCleanupState()).toBe('ABSENT');
    expect(calls.filter((call) => call === 'plugins disable sapilume')).toHaveLength(mask !== 0 || enabled ? 1 : 0);
  });

  it.skipIf(process.platform !== 'win32')('does not infer absent enablement from an unavailable CLI', async () => {
    const home = directory();
    const installer = new HermesPluginInstaller(home, expectation, { runner: { run: async () => ({ output: null, error: null }) } });
    await expect(installer.queryPluginCleanupState()).rejects.toThrow('Hermes enablement could not be observed');
  });

  it.skipIf(process.platform !== 'win32').each([1, 2, 3])('removes a verified remaining plugin file set without deleting the identity (%s)', async (mask) => {
    const home = directory();
    const calls: string[] = [];
    const installer = new HermesPluginInstaller(
      home,
      {
        ...expectation,
        nodePath: join(home, 'runtime', 'node.exe'),
        bridgeMainPath: join(home, 'bridge', 'main.js'),
        dataDir: join(home, 'data'),
        installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME),
      },
      { runner: runner(calls) },
    );
    mkdirSync(installer.pluginDir(), { recursive: true });
    const { files } = installer.pluginDefinition();
    for (const [index, file] of files.entries()) if ((mask & (1 << index)) !== 0) writeFileSync(file.path, file.content);
    installer.applyInstallationIdentity();
    writeFileSync(join(installer.pluginDir(), 'user-note.txt'), 'preserve unrelated file');
    await installer.removePluginDefinition();
    expect(files.map(({ path }) => existsSync(path))).toEqual([false, false]);
    expect(readFileSync(installer.installationIdPath(), 'utf8')).toBe(`${expectation.installationId}\n`);
    expect(readFileSync(join(installer.pluginDir(), 'user-note.txt'), 'utf8')).toBe('preserve unrelated file');
    expect(calls).toEqual(['plugins disable sapilume']);
  });

  it.skipIf(process.platform !== 'win32').each([0, 1])(
    'checks the entire native definition before publishing any file (foreign file %s)',
    async (foreignIndex) => {
      const home = directory();
      const calls: string[] = [];
      const installer = new HermesPluginInstaller(
        home,
        {
          ...expectation,
          nodePath: join(home, 'runtime', 'node.exe'),
          bridgeMainPath: join(home, 'bridge', 'main.js'),
          dataDir: join(home, 'data'),
          installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME),
        },
        { runner: runner(calls) },
      );
      mkdirSync(installer.pluginDir(), { recursive: true });
      const { files } = installer.pluginDefinition();
      const foreign = files[foreignIndex]!;
      writeFileSync(foreign.path, 'foreign native definition');
      await expect(installer.applyPluginDefinition()).rejects.toThrow('refusing to overwrite non-Sapilume plugin file');
      expect(readFileSync(foreign.path, 'utf8')).toBe('foreign native definition');
      expect(existsSync(files[1 - foreignIndex]!.path)).toBe(false);
      expect(calls).toEqual([]);
      await expect(installer.queryPluginCleanupState()).rejects.toThrow('plugin file is not Sapilume-owned');
      await expect(installer.removePluginDefinition()).rejects.toThrow('plugin file is not Sapilume-owned');
      await expect(installer.capturePluginState()).rejects.toThrow('plugin file is not Sapilume-owned');
      await expect(installer.restorePluginState('HERMES_PLUGIN_STATE_V1:0:0')).rejects.toThrow('plugin file is not Sapilume-owned');
      installer.applyInstallationIdentity();
      await expect(installer.uninstall()).rejects.toThrow('plugin file is not Sapilume-owned');
      expect(readFileSync(installer.installationIdPath(), 'utf8')).toBe(`${expectation.installationId}\n`);
      expect(readFileSync(foreign.path, 'utf8')).toBe('foreign native definition');
      expect(calls).toEqual([]);
    },
  );

  it('uses only the native instance observation for a remaining empty plugin directory', async () => {
    const home = directory();
    const calls: string[][] = [];
    let status = 'PUBLICATION_PENDING';
    const installer = new HermesPluginInstaller(home, expectation, {
      runner: {
        run: async ({ args }) => {
          calls.push([...args]);
          return { output: JSON.stringify({ name: 'sapilume', instance: null, status }), error: null };
        },
      },
    });
    mkdirSync(installer.pluginDir(), { recursive: true, mode: 0o700 });
    await expect(installer.captureResetInstance()).rejects.toThrow('native plugin instance is provisional');
    status = 'ABSENT';
    await expect(installer.captureResetInstance()).resolves.toBeNull();
    expect(calls).toEqual([
      ['plugins', 'instance', 'sapilume'],
      ['plugins', 'instance', 'sapilume'],
    ]);
  });

  it.runIf(process.platform === 'darwin')('requires a matching native result before unlinking owned plugin files', async () => {
    const home = directory();
    const instance = '23f5c182-1866-4be1-84ad-a38ad6f8f6d8';
    const operationKey = '507c85ce-50ec-4f48-b83a-cf207fd63625';
    const calls: string[][] = [];
    let resultInstance = '21cde373-381a-452d-9cf0-50aabc4ef31a';
    const installer = new HermesPluginInstaller(home, expectation, {
      runner: {
        run: async ({ args }) => {
          calls.push([...args]);
          return {
            output: JSON.stringify({ name: 'sapilume', expected_instance: resultInstance, operation_key: operationKey, status: 'APPLIED' }),
            error: null,
          };
        },
      },
    });
    mkdirSync(installer.pluginDir(), { recursive: true, mode: 0o700 });
    const { files } = installer.pluginDefinition();
    for (const file of files) writeFileSync(file.path, file.content, { mode: 0o600 });
    const note = join(installer.pluginDir(), 'unrelated.txt');
    writeFileSync(note, 'preserve');
    const parent = statSync(installer.pluginDir(), { bigint: true });
    const selected = { instance, dev: String(parent.dev), ino: String(parent.ino) };
    await expect(installer.retireResetInstance(selected, operationKey)).rejects.toThrow('native disable result differs from the reset intent');
    expect(files.every(({ path, content }) => readFileSync(path, 'utf8') === content)).toBe(true);
    resultInstance = instance;
    await installer.retireResetInstance(selected, operationKey);
    await installer.retireResetInstance(selected, operationKey);
    expect(files.every(({ path }) => !existsSync(path))).toBe(true);
    expect(readFileSync(note, 'utf8')).toBe('preserve');
    expect(calls).toEqual(Array.from({ length: 3 }, () => ['plugins', 'disable-result', operationKey]));
  });

  it('writes, enables, verifies, disables, and removes only the exact native plugin files', async () => {
    const home = directory();
    const calls: string[] = [];
    const installer = new HermesPluginInstaller(
      home,
      { ...expectation, installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME) },
      { runner: runner(calls) },
    );
    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    expect(readFileSync(installer.entryPath(), 'utf8')).toContain('ctx.register_hook("pre_llm_call", pre_llm_call)');
    writeFileSync(join(installer.pluginDir(), 'user-note.txt'), 'leave me');
    await installer.uninstall();
    expect(installer.residue()).toEqual([]);
    expect(existsSync(installer.entryPath())).toBe(false);
    expect(readFileSync(join(installer.pluginDir(), 'user-note.txt'), 'utf8')).toBe('leave me');
    expect(calls).toEqual(
      process.platform === 'win32'
        ? [
            'plugins list --enabled --user --json',
            'plugins enable sapilume --no-allow-tool-override',
            'plugins list --enabled --user --json',
            'plugins disable sapilume',
            'plugins list --enabled --user --json',
          ]
        : ['plugins list --enabled --user --json', 'plugins enable sapilume --no-allow-tool-override', 'plugins disable sapilume'],
    );
  });

  it.skipIf(process.platform !== 'win32')('rejects a successful disable response when native enablement remains', async () => {
    const home = directory();
    const calls: string[] = [];
    const cli = runner(calls);
    const installer = new HermesPluginInstaller(
      home,
      {
        ...expectation,
        nodePath: join(home, 'runtime', 'node.exe'),
        bridgeMainPath: join(home, 'bridge', 'main.js'),
        dataDir: join(home, 'data'),
        installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME),
      },
      {
        runner: {
          run: async (input) => {
            if (input.args[1] === 'disable') {
              calls.push(input.args.join(' '));
              return { output: 'ok', error: null };
            }
            return cli.run(input);
          },
        },
      },
    );
    await installer.installOrRepair();
    await expect(installer.uninstall()).rejects.toThrow('uninstall left native plugin enablement residue');
    expect(installer.residue()).toEqual([]);
    expect(existsSync(installer.installationIdPath())).toBe(false);
    expect(await installer.queryPluginCleanupState()).toBe('PARTIAL_CONFLICT');
    expect(calls.filter((call) => call === 'plugins disable sapilume')).toHaveLength(1);
  });

  it('refuses a foreign plugin, invalid runtime path, or symlink without mutating another owner', async () => {
    const home = directory();
    const pluginDir = join(home, 'plugins', 'sapilume');
    mkdirSync(pluginDir, { recursive: true });
    const entry = join(pluginDir, '__init__.py');
    writeFileSync(entry, '# foreign plugin\n');
    const installer = new HermesPluginInstaller(
      home,
      { ...expectation, installationIdPath: join(pluginDir, HERMES_INSTALLATION_ID_FILENAME) },
      { runner: runner([]) },
    );
    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(HermesPluginInstallFailed);
    expect(readFileSync(entry, 'utf8')).toBe('# foreign plugin\n');
    await expect(installer.uninstall()).rejects.toBeInstanceOf(HermesPluginInstallFailed);

    const invalidHome = join(directory(), 'missing');
    await expect(
      new HermesPluginInstaller(
        invalidHome,
        {
          ...expectation,
          nodePath: 'relative-node',
          installationIdPath: join(invalidHome, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME),
        },
        { runner: runner([]) },
      ).installOrRepair(),
    ).rejects.toBeInstanceOf(HermesPluginInstallFailed);
    expect(existsSync(invalidHome)).toBe(false);

    if (process.platform !== 'win32') {
      const linkedHome = directory();
      const linkedDir = join(linkedHome, 'plugins', 'sapilume');
      mkdirSync(linkedDir, { recursive: true });
      const outside = join(linkedHome, 'outside.py');
      writeFileSync(outside, 'outside');
      symlinkSync(outside, join(linkedDir, '__init__.py'));
      await expect(
        new HermesPluginInstaller(
          linkedHome,
          { ...expectation, installationIdPath: join(linkedDir, HERMES_INSTALLATION_ID_FILENAME) },
          { runner: runner([]) },
        ).installOrRepair(),
      ).rejects.toBeInstanceOf(HermesPluginInstallFailed);
      expect(readFileSync(outside, 'utf8')).toBe('outside');
    }
  });

  it('does not create a profile while inspecting or removing an absent plugin', async () => {
    const home = join(directory(), 'missing-hermes-home');
    const installer = new HermesPluginInstaller(
      home,
      { ...expectation, installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME) },
      { runner: runner([]) },
    );
    expect(installer.residue()).toEqual([]);
    await installer.uninstall();
    expect(existsSync(home)).toBe(false);
    expect(
      hermesPluginEntrySource({
        ...expectation,
        installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME),
      }),
    ).toContain('BRIDGE_MAIN_PATH');
  });

  it('preflights a foreign identity before enabling and rolls back only files and enablement created by the failed operation', async () => {
    const foreignHome = directory();
    const foreignPluginDir = join(foreignHome, 'plugins', 'sapilume');
    mkdirSync(foreignPluginDir, { recursive: true });
    const foreignIdentity = join(foreignPluginDir, HERMES_INSTALLATION_ID_FILENAME);
    writeFileSync(foreignIdentity, '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90\n');
    const foreignCalls: string[] = [];
    await expect(
      new HermesPluginInstaller(foreignHome, { ...expectation, installationIdPath: foreignIdentity }, { runner: runner(foreignCalls) }).installOrRepair(),
    ).rejects.toBeInstanceOf(HermesPluginInstallFailed);
    expect(foreignCalls).toEqual([]);
    expect(existsSync(join(foreignPluginDir, '__init__.py'))).toBe(false);

    const failedHome = directory();
    const failedIdentity = join(failedHome, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME);
    const failedCalls: string[] = [];
    const failing = new FailingIdentityHermesPluginInstaller(
      failedHome,
      { ...expectation, installationIdPath: failedIdentity },
      { runner: runner(failedCalls) },
    );
    await expect(failing.installOrRepair()).rejects.toBeInstanceOf(HermesPluginInstallFailed);
    expect(failedCalls).toEqual(['plugins list --enabled --user --json', 'plugins enable sapilume --no-allow-tool-override', 'plugins disable sapilume']);
    expect(existsSync(failing.entryPath())).toBe(false);
    expect(existsSync(failing.manifestPath())).toBe(false);
    expect(existsSync(failing.installationIdPath())).toBe(false);

    const retainedHome = directory();
    const retainedIdentity = join(retainedHome, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME);
    const retainedCalls: string[] = [];
    const retainedRunner = runner(retainedCalls);
    const retained = new HermesPluginInstaller(retainedHome, { ...expectation, installationIdPath: retainedIdentity }, { runner: retainedRunner });
    await retained.installOrRepair();
    retained.removeInstallationIdentity();
    const retainedEntry = readFileSync(retained.entryPath(), 'utf8');
    const beforeRetryCalls = retainedCalls.length;
    await expect(
      new FailingIdentityHermesPluginInstaller(
        retainedHome,
        { ...expectation, installationIdPath: retainedIdentity },
        { runner: retainedRunner },
      ).installOrRepair(),
    ).rejects.toBeInstanceOf(HermesPluginInstallFailed);
    expect(readFileSync(retained.entryPath(), 'utf8')).toBe(retainedEntry);
    expect(existsSync(retainedIdentity)).toBe(false);
    expect(retainedCalls.slice(beforeRetryCalls)).not.toContain('plugins disable sapilume');
  });
});
