import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import type { OpenClawCommandRunner } from './openclaw-cli.js';
import { OPENCLAW_PLUGIN_ID } from './openclaw-plugin-definition.js';
import { queryOpenClawPublicConfigPluginState } from './openclaw-public-config-plugin-observation.js';

const pluginRoot = resolve('isolated-openclaw-plugin-root');
const roots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-observation-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'OpenClaw observation fixture cleanup failed',
    roots.splice(0).map((root) => () => rmSync(root, { recursive: true, force: true })),
  );
});

function runnerFor(config: object, selectedRoot: string | null) {
  return {
    run: vi.fn<OpenClawCommandRunner['run']>(async ({ args }) => {
      if (args[0] === 'config') return { exitCode: 0, stdout: JSON.stringify(config), stderr: '' };
      if (args[1] === 'registry') return { exitCode: 0, stdout: JSON.stringify({ state: 'fresh', persisted: { installRecords: {} } }), stderr: '' };
      if (selectedRoot === null) return { exitCode: 1, stdout: '', stderr: `Plugin not found: ${OPENCLAW_PLUGIN_ID}` };
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          plugin: { id: OPENCLAW_PLUGIN_ID, rootDir: selectedRoot, enabled: true },
          install: { installPath: selectedRoot },
        }),
        stderr: '',
      };
    }),
  };
}

function selectedRunner(paths: readonly string[], selectedRoot: string | null) {
  return runnerFor(
    {
      load: { paths },
      entries: { [OPENCLAW_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true, allowPromptInjection: true } } },
    },
    selectedRoot,
  );
}

describe('OpenClaw public-config current CLI observation', () => {
  it.each([
    { config: {}, accepted: true },
    { config: { foreignSetting: true }, accepted: false },
  ])('accepts only OpenClaw-owned empty plugin config ($accepted)', async ({ config, accepted }) => {
    const observation = queryOpenClawPublicConfigPluginState(pluginRoot, {
      runner: runnerFor({ load: { paths: [] }, entries: { [OPENCLAW_PLUGIN_ID]: { enabled: true, config } } }, pluginRoot),
    });
    if (accepted) await expect(observation).resolves.toMatchObject({ entryPresent: true, configuredEnabled: true });
    else await expect(observation).rejects.toThrow('foreign OpenClaw plugin entry settings');
  });
});

describe('OpenClaw public-config selected-root observation', () => {
  it.each(['missing', 'empty', 'invalid-null'] as const)('distinguishes %s load paths before preparing a native prestate', async (kind) => {
    const runner = runnerFor({ load: kind === 'missing' ? {} : { paths: kind === 'empty' ? [] : null } }, null);
    const state = queryOpenClawPublicConfigPluginState(pluginRoot, { runner });
    if (kind === 'invalid-null') await expect(state).rejects.toThrow('invalid JSON');
    else await expect(state).resolves.toMatchObject({ loadPaths: kind === 'missing' ? null : [] });
    expect(runner.run.mock.calls.filter(([{ args }]) => args[0] !== 'config').every(([{ args }]) => args[1] === 'registry')).toBe(true);
  });

  it.each([
    { label: 'older same-ID root first', order: ['foreign', 'expected'], exact: false },
    { label: 'expected root first', order: ['expected', 'foreign'], exact: true },
    { label: 'only expected root', order: ['expected'], exact: true },
    { label: 'only foreign root', order: ['foreign'], exact: false },
  ])('matches the upstream first-config-rank selected root: $label', async ({ order, exact }) => {
    const root = temporaryRoot();
    const expectedRoot = join(root, 'expected');
    const foreignRoot = join(root, 'foreign');
    const paths = order.map((candidate) => (candidate === 'expected' ? expectedRoot : foreignRoot));

    const state = await queryOpenClawPublicConfigPluginState(expectedRoot, { runner: selectedRunner(paths, paths[0]!) });

    expect(state.registered).toBe(true);
    expect(state.exactRegistration).toBe(exact);
  });

  it('retains the whole path list including spelling, order and unrelated duplicates', async () => {
    const root = temporaryRoot();
    const expectedRoot = join(root, 'expected');
    const alternateSpelling = expectedRoot.toUpperCase();
    const paths = [join(root, 'foreign'), expectedRoot, alternateSpelling, join(root, 'foreign'), expectedRoot];

    const state = await queryOpenClawPublicConfigPluginState(expectedRoot, { runner: selectedRunner(paths, expectedRoot) });

    expect(state.loadPaths).toEqual(paths);
  });

  it.skipIf(process.platform === 'win32')('does not fold distinct POSIX path casing into an exact registration', async () => {
    const root = temporaryRoot();
    const expectedRoot = join(root, 'expected');
    const differentlyCasedRoot = expectedRoot.toUpperCase();

    await expect(
      queryOpenClawPublicConfigPluginState(expectedRoot, { runner: selectedRunner([differentlyCasedRoot], differentlyCasedRoot) }),
    ).resolves.toMatchObject({
      registered: true,
      exactRegistration: false,
    });
  });

  it('compares the inspected selected root by realpath', async () => {
    const root = temporaryRoot();
    const expectedRoot = join(root, 'expected');
    const aliasRoot = join(root, 'expected-alias');
    mkdirSync(expectedRoot);
    symlinkSync(expectedRoot, aliasRoot, 'junction');

    await expect(queryOpenClawPublicConfigPluginState(expectedRoot, { runner: selectedRunner([aliasRoot], aliasRoot) })).resolves.toMatchObject({
      registered: true,
      exactRegistration: true,
    });
  });

  it('does not trust the path list when inspect cannot select the plugin', async () => {
    const root = temporaryRoot();

    await expect(queryOpenClawPublicConfigPluginState(root, { runner: selectedRunner([root], null) })).resolves.toMatchObject({
      registered: false,
      exactRegistration: false,
      enabled: false,
    });
  });

  it('propagates inspect failures instead of inferring exactness from configured paths', async () => {
    const root = temporaryRoot();
    const runner = selectedRunner([root], root);
    const failingRunner: OpenClawCommandRunner = {
      run: async (input) => (input.args[1] !== 'inspect' ? runner.run(input) : { exitCode: 1, stdout: '', stderr: 'inspect timed out' }),
    };

    await expect(queryOpenClawPublicConfigPluginState(root, { runner: failingRunner })).rejects.toThrow('plugin inspect failed: inspect timed out');
  });

  it('propagates an inspect timeout instead of inferring exactness from configured paths', async () => {
    const root = temporaryRoot();
    const runner = selectedRunner([root], root);
    const timingOutRunner: OpenClawCommandRunner = {
      run: async (input) => {
        if (input.args[1] !== 'inspect') return runner.run(input);
        throw new Error('inspect timed out');
      },
    };

    await expect(queryOpenClawPublicConfigPluginState(root, { runner: timingOutRunner })).rejects.toThrow('inspect timed out');
  });
});
