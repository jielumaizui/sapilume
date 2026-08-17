import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');

function productionFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return productionFiles(path);
    return entry.name.endsWith('.ts') && !/\.(?:test|integration)\.ts$/u.test(entry.name) ? [path] : [];
  });
}

const platformSources = [
  ...productionFiles(join(repositoryRoot, 'apps')),
  ...productionFiles(join(repositoryRoot, 'packages')),
];

describe('P2-06 platform-service ownership boundary', () => {
  it('keeps macOS launchctl and the default service location in one shared native owner', () => {
    const launchctlOwners = platformSources
      .filter((path) => /execFile\(\s*['"]launchctl['"]/u.test(readFileSync(path, 'utf8')))
      .map((path) => relative(repositoryRoot, path));
    const locationOwners = platformSources
      .filter((path) => /Library', 'LaunchAgents'/u.test(readFileSync(path, 'utf8')))
      .map((path) => relative(repositoryRoot, path));

    expect(launchctlOwners).toEqual([
      'packages/agent-connector-bridge/src/macos-core-service.ts',
    ]);
    expect(locationOwners).toEqual([
      'packages/agent-connector-bridge/src/macos-core-service.ts',
    ]);
    expect(existsSync(join(repositoryRoot, 'apps/core/src/platform/macos-launcher.ts'))).toBe(false);
  });

  it('keeps generic composition and bridge clients on the explicit service port', () => {
    const main = readFileSync(join(repositoryRoot, 'apps/core/src/main.ts'), 'utf8');
    const root = readFileSync(join(repositoryRoot, 'apps/core/src/composition/root.ts'), 'utf8');
    const client = readFileSync(
      join(repositoryRoot, 'packages/agent-connector-bridge/src/core-client.ts'),
      'utf8',
    );

    expect(main).toContain('requireInstallLifecyclePlatform');
    expect(main).not.toMatch(/MacosPlatformAdapter|MacosCoreLauncher|ProcessLaunchctlRunner/u);
    expect(root).toContain('createDefaultPlatformAdapter');
    expect(root).not.toContain('MacosPlatformAdapter');
    expect(client).toContain("from './macos-core-service.js';");
    expect(client).not.toMatch(/runLaunchctl|kickstartViaLaunchAgent|defaultLaunchAgentPlistPath/u);
  });
});
