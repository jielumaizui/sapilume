import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OpenClawCommandRunner } from './openclaw-cli.js';
import { OPENCLAW_PLUGIN_ID } from './openclaw-plugin-definition.js';
import { queryOpenClawPublicConfigPluginState } from './openclaw-public-config-plugin-observation.js';

const pluginRoot = resolve('isolated-openclaw-plugin-root');

function runnerFor(config: object): OpenClawCommandRunner {
  return {
    run: async ({ args }) => {
      if (args[0] === 'config')
        return {
          exitCode: 0,
          stdout: JSON.stringify({ load: { paths: [] }, entries: { [OPENCLAW_PLUGIN_ID]: { enabled: true, config } } }),
          stderr: '',
        };
      if (args[1] === 'registry') return { exitCode: 0, stdout: JSON.stringify({ state: 'fresh', persisted: { installRecords: {} } }), stderr: '' };
      return {
        exitCode: 0,
        stdout: JSON.stringify({ plugin: { id: OPENCLAW_PLUGIN_ID, rootDir: pluginRoot, enabled: true }, install: { installPath: pluginRoot } }),
        stderr: '',
      };
    },
  };
}

describe('OpenClaw public-config current CLI observation', () => {
  it.each([
    { config: {}, accepted: true },
    { config: { foreignSetting: true }, accepted: false },
  ])('accepts only OpenClaw-owned empty plugin config ($accepted)', async ({ config, accepted }) => {
    const observation = queryOpenClawPublicConfigPluginState(pluginRoot, { runner: runnerFor(config) });
    if (accepted) await expect(observation).resolves.toMatchObject({ entryPresent: true, configuredEnabled: true });
    else await expect(observation).rejects.toThrow('foreign OpenClaw plugin entry settings');
  });
});
