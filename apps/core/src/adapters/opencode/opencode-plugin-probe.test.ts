import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENCODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/opencode-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { OPENCODE_PLUGIN_FILENAME, openCodePluginSource } from './opencode-plugin-definition.js';
import { FileOpenCodePluginProbe } from './opencode-plugin-probe.js';

const directories: string[] = [];
const expectation = {
  dataDir: '/opt/Sapilume/test-data',
  bridgePluginPath: '/opt/Sapilume/apps/opencode-connector/dist/plugin.js',
  installationIdPath: '/opt/Sapilume/opencode/plugins/.sapilume-installation-id',
  installationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
};

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-opencode-plugin-probe-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'OpenCode fixture cleanup failed',
    directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  );
});

describe('FileOpenCodePluginProbe', () => {
  it('treats a missing documented plugin directory as unconfigured rather than an error', async () => {
    await expect(new FileOpenCodePluginProbe(join(fixture(), 'plugins'), expectation).probeOpenCodePlugin()).resolves.toEqual({
      configured: false,
      definitionDigest: null,
      error: null,
    });
  });

  it('accepts only the exact Sapilume-owned entry and reports definition drift without replacing it', async () => {
    const plugins = join(fixture(), 'plugins');
    mkdirSync(plugins);
    const path = join(plugins, OPENCODE_PLUGIN_FILENAME);
    const probeExpectation = { ...expectation, installationIdPath: join(plugins, OPENCODE_INSTALLATION_ID_FILENAME) };
    writeFileSync(path, openCodePluginSource(probeExpectation));
    writeFileSync(probeExpectation.installationIdPath, `${probeExpectation.installationId}\n`);
    await expect(new FileOpenCodePluginProbe(plugins, probeExpectation).probeOpenCodePlugin()).resolves.toMatchObject({
      configured: true,
      definitionDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
      error: null,
    });

    writeFileSync(path, `${openCodePluginSource(probeExpectation)}// drift\n`);
    await expect(new FileOpenCodePluginProbe(plugins, probeExpectation).probeOpenCodePlugin()).resolves.toEqual({
      configured: false,
      definitionDigest: null,
      error: null,
    });
  });

  it.skipIf(process.platform === 'win32')('rejects a symlinked entry without following another owner', async () => {
    const plugins = join(fixture(), 'plugins');
    mkdirSync(plugins);
    const outside = join(fixture(), 'outside.ts');
    writeFileSync(outside, openCodePluginSource(expectation));
    symlinkSync(outside, join(plugins, OPENCODE_PLUGIN_FILENAME));

    await expect(new FileOpenCodePluginProbe(plugins, expectation).probeOpenCodePlugin()).resolves.toMatchObject({
      configured: false,
      definitionDigest: null,
      error: expect.stringContaining('CONNECTOR_PATH_NOT_REGULAR_FILE'),
    });
  });

  it.skipIf(process.platform === 'win32')('rejects a symlinked OpenCode config root instead of probing another owner', async () => {
    const container = fixture();
    const realConfig = fixture();
    const plugins = join(realConfig, 'plugins');
    mkdirSync(plugins);
    writeFileSync(join(plugins, OPENCODE_PLUGIN_FILENAME), openCodePluginSource(expectation));
    const linkedConfig = join(container, 'opencode-link');
    symlinkSync(realConfig, linkedConfig);

    await expect(new FileOpenCodePluginProbe(join(linkedConfig, 'plugins'), expectation).probeOpenCodePlugin()).resolves.toMatchObject({
      configured: false,
      definitionDigest: null,
      error: expect.stringContaining('CONNECTOR_PATH_NOT_DIRECTORY'),
    });
  });

  it('requires the data-directory scoped identity alongside the exact entry', async () => {
    const plugins = join(fixture(), 'plugins');
    mkdirSync(plugins);
    const probeExpectation = { ...expectation, installationIdPath: join(plugins, OPENCODE_INSTALLATION_ID_FILENAME) };
    writeFileSync(join(plugins, OPENCODE_PLUGIN_FILENAME), openCodePluginSource(probeExpectation));
    writeFileSync(probeExpectation.installationIdPath, '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90\n');

    await expect(new FileOpenCodePluginProbe(plugins, probeExpectation).probeOpenCodePlugin()).resolves.toEqual({
      configured: false,
      definitionDigest: null,
      error: 'Sapilume OpenCode installation identity differs from this data directory',
    });
  });
});
