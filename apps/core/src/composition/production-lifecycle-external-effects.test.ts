import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeCodeExpectedHook } from '../adapters/claude-code/claude-code-hook-definition.js';
import type { CodexCliRunner } from '../adapters/codex/codex-cli-process.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { resolveInstallLayout } from './install-layout.js';
import { LIFECYCLE_EXTERNAL_EFFECT_KINDS } from './lifecycle-external-effects.js';
import { createProductionLifecycleExternalEffects } from './production-lifecycle-external-effects.js';

const unusedCodexRunner: CodexCliRunner = {
  run: () => Promise.reject(new Error('plan must not invoke Codex CLI')),
};
const roots: string[] = [];
afterEach(() => {
  runAllCleanups(
    'production lifecycle external effects fixture cleanup failed',
    roots
      .splice(0)
      .reverse()
      .map((root) => () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

describe('production lifecycle external effects', () => {
  it('plans the complete frozen denominator from control assets and installation-scoped identity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-production-effects-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, join(root, 'installation'));
    const templates = join(layout.externalAssetsRoot, 'codex-marketplace');
    mkdirSync(templates, { recursive: true });
    for (const name of ['marketplace.json', 'plugin.json', 'mcp.json', 'hooks.json']) {
      const content =
        name === 'hooks.json'
          ? JSON.stringify({
              hooks: {
                SessionStart: [
                  {
                    hooks: [{ type: 'command', command: '"__SAPILUME_NODE__" "__SAPILUME_BRIDGE_MAIN__" --hook' }],
                  },
                ],
              },
            })
          : `${name}:__SAPILUME_NODE__:__SAPILUME_BRIDGE_MAIN__:__SAPILUME_PLUGIN_VERSION__\n`;
      writeFileSync(join(templates, name), content);
    }
    const payload = lifecyclePayloadFixture(layout.installationRoot, 'ACTIVE');
    const registry = createProductionLifecycleExternalEffects({
      layout,
      codexRunner: unusedCodexRunner,
      cliTimeoutMs: 1_000,
    });
    const first = await registry.plan({ installationId: payload.launcherControl.installationId });
    expect(first.map(({ kind }) => kind)).toEqual(LIFECYCLE_EXTERNAL_EFFECT_KINDS);
    expect(first).toHaveLength(14);
    expect(first.every(({ definitionDigest }) => /^sha256:[0-9a-f]{64}$/u.test(definitionDigest))).toBe(true);
    expect(first.find(({ kind }) => kind === 'codex-marketplace')?.objectRef).toBe(join(layout.controlRoot, 'codex-marketplace'));
    expect(first.find(({ kind }) => kind === 'openclaw-plugin-root')?.objectRef.startsWith(layout.controlRoot)).toBe(true);

    const second = await registry.plan({ installationId: randomUUID() });
    const identityKinds = new Set(LIFECYCLE_EXTERNAL_EFFECT_KINDS.filter((kind) => kind.endsWith('installation-identity')));
    for (let index = 0; index < first.length; index += 1) {
      expect(second[index]!.objectRef).toBe(first[index]!.objectRef);
      if (identityKinds.has(first[index]!.kind)) {
        expect(second[index]!.definitionDigest).not.toBe(first[index]!.definitionDigest);
      }
    }
  });

  it('routes owned partial Claude hooks through exact cleanup and preserves foreign entries', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-production-effects-partial-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, join(root, 'installation'));
    const payload = lifecyclePayloadFixture(layout.installationRoot, 'ACTIVE');
    const context = { installationId: payload.launcherControl.installationId };
    const registry = createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, cliTimeoutMs: 1_000 });
    const planned = await registry.planSubset(['claude-code-hooks'], context);
    const expectation = {
      nodePath: layout.stableRuntimeEntrypointPath,
      bridgeMainPath: join(layout.externalAssetsRoot, 'claude-code-connector', 'main.js'),
    };
    mkdirSync(layout.claudeCodeHome, { recursive: true });
    const settingsPath = join(layout.claudeCodeHome, 'settings.json');
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          SessionStart: [claudeCodeExpectedHook(expectation, 'SessionStart')],
          SessionEnd: [{ hooks: [{ type: 'command', command: 'foreign-hook' }] }],
        },
      }),
    );

    await registry.remove(planned, context);

    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({
      hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'foreign-hook' }] }] },
    });
  });

  it('preflights every Cline effect before publishing into a profile with a foreign identity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-production-effects-cline-preflight-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home'), CLINE_HOME: join(root, 'cline-profile') }, join(root, 'installation'));
    const payload = lifecyclePayloadFixture(layout.installationRoot, 'ACTIVE');
    const context = { installationId: payload.launcherControl.installationId };
    const registry = createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, cliTimeoutMs: 1_000 });
    const planned = await registry.planSubset(['cline-plugin', 'cline-session-shutdown-hook', 'cline-installation-identity'], context);
    const pluginPath = join(layout.clineHome, 'plugins', 'sapilume.js');
    const hookPath = join(layout.clineHome, 'hooks', 'SessionShutdown.js');
    const identityPath = join(layout.clineHome, 'plugins', CLINE_INSTALLATION_ID_FILENAME);
    mkdirSync(join(layout.clineHome, 'plugins'), { recursive: true });
    writeFileSync(identityPath, 'foreign-cline-installation\n');

    await expect(registry.prepareApplySubset(planned, context)).rejects.toThrow(/refusing to overwrite|not Sapilume-owned|file is not Sapilume-owned/u);

    expect(existsSync(pluginPath)).toBe(false);
    expect(existsSync(hookPath)).toBe(false);
    expect(readFileSync(identityPath, 'utf8')).toBe('foreign-cline-installation\n');
  });
});
