import { productionResourceCleanupPolicy } from '../../../support/resource-cleanup.js';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { HermesInstallationProbe } from './hermes-probe.js';

const directories: string[] = [];
function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-hermes-probe-'));
  directories.push(value);
  return value;
}
afterEach(() => {
  const cleanups: Array<() => void> = [];
  while (directories.length > 0) {
    const directory = directories.pop()!;
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  }
  productionResourceCleanupPolicy.run('Hermes probe fixture cleanup failed', cleanups);
});

describe('HermesInstallationProbe', () => {
  it('uses the documented version surface and isolated HERMES_HOME identity', async () => {
    const home = directory();
    const pluginDir = join(home, 'plugins', 'sapilume');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, HERMES_INSTALLATION_ID_FILENAME), '8a5827d6-d759-43c5-93be-6e833ed0edbd\n');
    const environments: NodeJS.ProcessEnv[] = [];
    const result = await new HermesInstallationProbe(1_000, {
      hermesHome: home,
      pluginDir,
      executable: 'hermes-under-test',
      versionRunner: async (input) => {
        environments.push(input.environment);
        return { output: 'hermes 0.20.0', error: null };
      },
    }).probeHermes();
    expect(result).toEqual({
      cli: { version: '0.20.0', error: null },
      installationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
      installationIdError: null,
    });
    expect(environments[0]?.['HERMES_HOME']).toBe(home);
  });

  it('does not guess an unsupported output or a missing executable into a supported installation', async () => {
    await expect(
      new HermesInstallationProbe(1_000, {
        pluginDir: join(directory(), 'missing'),
        versionRunner: async () => ({ output: 'future semantic version', error: null }),
      }).probeHermes(),
    ).resolves.toMatchObject({ cli: { version: null, error: expect.stringMatching(/unparseable/u) } });
    await expect(
      new HermesInstallationProbe(1_000, {
        ...(process.platform === 'win32' ? { hermesHome: directory() } : {}),
        versionRunner: async () => ({ output: null, error: null }),
      }).probeHermes(),
    ).resolves.toMatchObject({ cli: { version: null, error: null } });
  });
});
