import { describe, expect, it } from 'vitest';
import { createOpenClawPlatformComposition, openClawPublicConfigPlatform } from './openclaw-platform-composition.js';
import { OpenClawPublicConfigPluginInstaller } from './openclaw-public-config-plugin-installer.js';
import { OpenClawPublicConfigPluginProbe } from './openclaw-public-config-plugin-probe.js';

const input = {
  bridgePluginPath: '/sapilume/runtime/openclaw-connector.js',
  dataDir: '/sapilume/data',
  pluginRoot: '/sapilume/data/agent-plugins/openclaw',
  installationId: '3d788285-9e22-4c51-a87e-86a063d06e3b',
  timeoutMs: 1_000,
} as const;

describe('OpenClaw platform composition', () => {
  it.each(['darwin', 'win32'] as const)('uses the public config lifecycle on supported %s hosts', (platform) => {
    expect(openClawPublicConfigPlatform(platform)).toBe(true);
    const composition = createOpenClawPlatformComposition({ ...input, platform });
    expect(composition.lifecycle).toBeInstanceOf(OpenClawPublicConfigPluginInstaller);
    expect(composition.probes.plugin).toBeInstanceOf(OpenClawPublicConfigPluginProbe);
    expect(composition.requireSupportedVersionForDefaultPreference).toBe(true);
  });

  it('fails closed instead of restoring the retired lifecycle on unsupported hosts', () => {
    expect(openClawPublicConfigPlatform('linux')).toBe(false);
    expect(() => createOpenClawPlatformComposition({ ...input, platform: 'linux' })).toThrow('OPENCLAW_PLATFORM_UNSUPPORTED');
  });
});
