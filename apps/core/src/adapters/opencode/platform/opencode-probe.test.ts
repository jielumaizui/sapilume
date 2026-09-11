import { productionResourceCleanupPolicy } from '../../../support/resource-cleanup.js';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OPENCODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/opencode-connector-extension-contract';
import { OpenCodeInstallationProbe } from './opencode-probe.js';

const directories: string[] = [];

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-opencode-probe-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'OpenCode fixture cleanup failed',
    directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  );
});

describe('OpenCodeInstallationProbe', () => {
  it('combines only the documented CLI version and owned installation identity', async () => {
    const plugins = join(fixture(), 'plugins');
    mkdirSync(plugins);
    writeFileSync(join(plugins, OPENCODE_INSTALLATION_ID_FILENAME), '8a5827d6-d759-43c5-93be-6e833ed0edbd\n');

    await expect(
      new OpenCodeInstallationProbe(1_000, {
        pluginDir: plugins,
        versionRunner: async () => ({ output: 'OpenCode 1.18.18\n', error: null }),
      }).probeOpenCode(),
    ).resolves.toEqual({
      cli: { version: '1.18.18', error: null },
      installationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
      installationIdError: null,
    });
  });

  it('does not manufacture CLI availability or accept an invalid identity', async () => {
    const plugins = join(fixture(), 'plugins');
    mkdirSync(plugins);
    writeFileSync(join(plugins, OPENCODE_INSTALLATION_ID_FILENAME), 'not-an-identity\n');
    const result = await new OpenCodeInstallationProbe(1_000, {
      pluginDir: plugins,
      versionRunner: async () => ({ output: null, error: null }),
    }).probeOpenCode();
    expect(result).toEqual({
      cli: { version: null, error: null },
      installationId: null,
      installationIdError: 'Sapilume OpenCode installation identity is invalid',
    });
  });

  it.skipIf(process.platform === 'win32')('rejects a symlinked installation identity instead of reading another owner', async () => {
    const plugins = join(fixture(), 'plugins');
    mkdirSync(plugins);
    const outside = join(fixture(), 'outside');
    writeFileSync(outside, '8a5827d6-d759-43c5-93be-6e833ed0edbd\n');
    symlinkSync(outside, join(plugins, OPENCODE_INSTALLATION_ID_FILENAME));

    await expect(
      new OpenCodeInstallationProbe(1_000, {
        pluginDir: plugins,
        versionRunner: async () => ({ output: '1.18.18\n', error: null }),
      }).probeOpenCode(),
    ).resolves.toMatchObject({
      installationId: null,
      installationIdError: 'Sapilume OpenCode installation identity is not a regular file',
    });
  });

  it('rejects a linked OpenCode config root instead of reading its identity', async () => {
    const container = fixture();
    const realConfig = fixture();
    const plugins = join(realConfig, 'plugins');
    mkdirSync(plugins);
    writeFileSync(join(plugins, OPENCODE_INSTALLATION_ID_FILENAME), '8a5827d6-d759-43c5-93be-6e833ed0edbd\n');
    const linkedConfig = join(container, 'opencode-link');
    symlinkSync(realConfig, linkedConfig, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(
      new OpenCodeInstallationProbe(1_000, {
        pluginDir: join(linkedConfig, 'plugins'),
        versionRunner: async () => ({ output: '1.18.18\n', error: null }),
      }).probeOpenCode(),
    ).resolves.toMatchObject({
      installationId: null,
      installationIdError: 'OpenCode plugin directory is not a real directory',
    });
  });
});
