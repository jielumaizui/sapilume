import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CodexCliRunner } from '../adapters/codex/codex-cli-process.js';
import { resolveInstallLayout } from './install-layout.js';
import { LIFECYCLE_EXTERNAL_EFFECT_KINDS } from './lifecycle-external-effects.js';
import { createProductionLifecycleExternalEffects } from './production-lifecycle-external-effects.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';

const unusedCodexRunner: CodexCliRunner = {
  run: () => Promise.reject(new Error('plan must not invoke Codex CLI')),
};

describe('production lifecycle external effects', () => {
  it('plans the complete frozen denominator from control assets and installation-scoped identity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-production-effects-'));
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
});
