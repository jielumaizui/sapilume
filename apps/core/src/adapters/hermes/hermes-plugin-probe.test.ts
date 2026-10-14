import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { hermesPluginEntrySource, hermesPluginManifestSource } from './hermes-plugin-definition.js';
import { enabledPluginNames, FileHermesPluginProbe } from './hermes-plugin-probe.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';

const directories: string[] = [];
const expectation = {
  nodePath: '/opt/Sapilume/node',
  bridgeMainPath: '/opt/Sapilume/apps/hermes-connector/dist/main.js',
  dataDir: '/var/tmp/sapilume-data',
  installationIdPath: '/unused/.sapilume-installation-id',
  installationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
};

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-hermes-probe-'));
  directories.push(value);
  return value;
}

function configured(pluginDir: string): void {
  const expected = { ...expectation, installationIdPath: join(pluginDir, HERMES_INSTALLATION_ID_FILENAME) };
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'plugin.yaml'), hermesPluginManifestSource());
  writeFileSync(join(pluginDir, '__init__.py'), hermesPluginEntrySource(expected));
  writeFileSync(expected.installationIdPath, `${expected.installationId}\n`);
}

beforeEach(() => {
  if (process.platform !== 'win32') return;
  const home = directory();
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HERMES_HOME', home);
});

afterEach(() => {
  try {
    if (process.platform === 'win32') {
      runAllCleanups(
        'Hermes probe fixture cleanup failed',
        directories.splice(0).map((directory) => () => rmSync(directory, { recursive: true, force: true })),
      );
    } else {
      while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
    }
  } finally {
    if (process.platform === 'win32') vi.unstubAllEnvs();
  }
});

describe('FileHermesPluginProbe', () => {
  it('requires an exact native definition and official CLI enablement', async () => {
    const pluginDir = directory();
    configured(pluginDir);
    const status = await new FileHermesPluginProbe(
      pluginDir,
      {
        ...expectation,
        installationIdPath: join(pluginDir, HERMES_INSTALLATION_ID_FILENAME),
      },
      {
        hermesHome: process.platform === 'win32' ? pluginDir : join(pluginDir, '..'),
        runner: {
          run: async ({ args }) => {
            expect(args).toEqual(['plugins', 'list', '--enabled', '--user', '--json']);
            return {
              output: JSON.stringify([
                {
                  name: 'sapilume',
                  status: 'enabled',
                  version: '1.0.0',
                  description: 'Sapilume native Context and conversation connector',
                  source: 'user',
                },
              ]),
              error: null,
            };
          },
        },
      },
    ).probeHermesPlugin();
    expect(status).toMatchObject({
      configured: true,
      damaged: false,
      definitionDigest: expect.stringMatching(/^sha256:/u),
      error: null,
    });
  });

  it('separates absent, disabled, damaged, and CLI-failed states without treating a foreign file as owned', async () => {
    const absent = await new FileHermesPluginProbe(join(directory(), 'missing'), expectation).probeHermesPlugin();
    expect(absent).toEqual({ configured: false, definitionDigest: null, damaged: false, error: null });

    const disabledDir = directory();
    configured(disabledDir);
    await expect(
      new FileHermesPluginProbe(
        disabledDir,
        {
          ...expectation,
          installationIdPath: join(disabledDir, HERMES_INSTALLATION_ID_FILENAME),
        },
        { runner: { run: async () => ({ output: '[]', error: null }) } },
      ).probeHermesPlugin(),
    ).resolves.toEqual({ configured: false, definitionDigest: null, damaged: false, error: null });

    const damagedDir = directory();
    configured(damagedDir);
    writeFileSync(join(damagedDir, '__init__.py'), '# foreign plugin\n');
    await expect(
      new FileHermesPluginProbe(damagedDir, {
        ...expectation,
        installationIdPath: join(damagedDir, HERMES_INSTALLATION_ID_FILENAME),
      }).probeHermesPlugin(),
    ).resolves.toEqual({ configured: false, definitionDigest: null, damaged: true, error: null });

    const failedDir = directory();
    configured(failedDir);
    await expect(
      new FileHermesPluginProbe(
        failedDir,
        {
          ...expectation,
          installationIdPath: join(failedDir, HERMES_INSTALLATION_ID_FILENAME),
        },
        { runner: { run: async () => ({ output: null, error: new Error('CLI failed') }) } },
      ).probeHermesPlugin(),
    ).resolves.toEqual({ configured: false, definitionDigest: null, damaged: false, error: 'CLI failed' });
  });

  it('fails closed when Hermes changes the documented JSON list schema', async () => {
    const pluginDir = directory();
    configured(pluginDir);
    const probe = new FileHermesPluginProbe(
      pluginDir,
      {
        ...expectation,
        installationIdPath: join(pluginDir, HERMES_INSTALLATION_ID_FILENAME),
      },
      { runner: { run: async () => ({ output: JSON.stringify(['sapilume']), error: null }) } },
    );

    await expect(probe.probeHermesPlugin()).resolves.toEqual({
      configured: false,
      definitionDigest: null,
      damaged: false,
      error: 'Hermes enabled-plugin entry is invalid',
    });
  });
});

describe('Hermes enabled-plugin additive metadata', () => {
  const enabled = { name: 'sapilume', status: 'enabled', version: '1.0.0', description: 'Sapilume', source: 'user' };
  it('accepts the current removed annotation and future additive metadata without losing the required native fields', () => {
    expect(enabledPluginNames(JSON.stringify([{ ...enabled, removed: null, futureMetadata: { value: 1 } }]))).toEqual(['sapilume']);
    expect(enabledPluginNames(JSON.stringify([enabled]))).toEqual(['sapilume']);
  });
  it('does not admit a catalog-removed plugin even if the saved enablement remains', () => {
    expect(enabledPluginNames(JSON.stringify([{ ...enabled, removed: 'withdrawn by upstream' }]))).toEqual([]);
  });
  it.each([{ name: null }, { status: 'disabled' }, { removed: true }, { version: null }])('rejects invalid required semantics: %j', (invalid) => {
    expect(() => enabledPluginNames(JSON.stringify([{ ...enabled, ...invalid }]))).toThrow('Hermes enabled-plugin entry is invalid');
  });
});
