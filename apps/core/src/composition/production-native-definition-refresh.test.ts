import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeCodeHookInstaller } from '../adapters/claude-code/claude-code-hook-installer.js';
import type { HermesCliRunner } from '../adapters/hermes/hermes-cli.js';
import { HermesPluginInstaller } from '../adapters/hermes/hermes-plugin-installer.js';
import { OpenCodePluginInstaller } from '../adapters/opencode/opencode-plugin-installer.js';
import { canonicalJson, canonicalJsonScj1 } from '../support/canonical-json.js';
import { managedAgentPaths, resolveInstallLayout, resolveWindowsInstallLayout } from './install-layout.js';
import { codexPluginTemplatesDir } from './paths.js';
import { createProductionLifecycleExternalEffects } from './production-lifecycle-external-effects.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const digest = (value: unknown): string => `sha256:${createHash('sha256').update(canonicalJsonScj1(value)).digest('hex')}`;
function fixture(hermesRunner?: HermesCliRunner) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-native-refresh-'));
  roots.push(root);
  const env = { HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), LOCALAPPDATA: join(root, 'local') };
  const layout = (process.platform === 'win32' ? resolveWindowsInstallLayout : resolveInstallLayout)(env, join(root, 'installation'));
  const managed = managedAgentPaths(layout);
  cpSync(codexPluginTemplatesDir, managed.assets['codex-marketplace'], { recursive: true });
  const context = { installationId: randomUUID() };
  const registry = createProductionLifecycleExternalEffects({
    layout,
    codexRunner: {
      run: async () => {
        throw new Error('unrequested CLI mutation');
      },
    },
    hermesRunner,
    cliTimeoutMs: 100,
  });
  return { layout, managed, context, registry };
}

describe('receipt authenticated native definition refresh', () => {
  it('updates an installed OpenCode entry from its actual old receipt and refuses a one-byte foreign edit', async () => {
    const { layout, managed, context, registry } = fixture();
    const adapter = new OpenCodePluginInstaller(layout.openCodeConfigDir, {
      bridgePluginPath: managed.assets['opencode-connector/plugin.js'],
      dataDir: managed.dataDir,
      installationIdPath: managed.openCodeInstallationIdPath,
      installationId: context.installationId,
    });
    const next = adapter.pluginDefinition();
    const old = { ...next, content: '// isolated earlier owned definition\nexport default {};\n' };
    mkdirSync(dirname(old.path), { recursive: true });
    writeFileSync(old.path, old.content, { mode: 0o600 });
    const expected = await registry.plan(context);
    const previous = expected.map((effect) => (effect.kind === 'opencode-plugin' ? { ...effect, definitionDigest: digest(old) } : effect));
    const plan = await registry.prepareRefresh(previous, context);
    expect(plan.replacements).toHaveLength(1);
    writeFileSync(old.path, old.content + ' ');
    await expect(registry.prepareRefresh(previous, context)).rejects.toThrow(/differs from its receipt/u);
    await expect(registry.applyRefresh(plan.replacements, context)).rejects.toThrow(/changed outside/u);
    writeFileSync(old.path, old.content);
    await registry.applyRefresh(plan.replacements, context);
    await registry.applyRefresh(plan.replacements, context);
    expect(readFileSync(next.path, 'utf8')).toBe(next.content);
    expect(await registry.prepareRefresh(plan.effects, context)).toMatchObject({ replacements: [] });
  });

  it('retires exact Claude shell hooks using the old receipt while retaining foreign settings', async () => {
    const { layout, managed, context, registry } = fixture();
    const expectation = { nodePath: managed.nodePath, bridgeMainPath: managed.assets['claude-code-connector/main.js'] };
    const adapter = new ClaudeCodeHookInstaller(layout.claudeCodeHome, expectation);
    const hooks = Object.fromEntries(
      ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'].map((event) => [
        event,
        {
          hooks: [{ type: 'command', command: `"${expectation.nodePath}" "${expectation.bridgeMainPath}" --hook`, timeout: event === 'SessionEnd' ? 3 : 10 }],
        },
      ]),
    );
    const definition = { path: adapter.hookDefinition().path, definitionDigest: `sha256:${createHash('sha256').update(canonicalJson(hooks)).digest('hex')}` };
    mkdirSync(layout.claudeCodeHome, { recursive: true });
    writeFileSync(
      definition.path,
      JSON.stringify({ theme: 'preserve', hooks: Object.fromEntries(Object.entries(hooks).map(([event, entry]) => [event, [entry]])) }),
    );
    const expected = await registry.plan(context);
    const previous = expected.map((effect) => (effect.kind === 'claude-code-hooks' ? { ...effect, definitionDigest: digest(definition) } : effect));
    const plan = await registry.prepareRefresh(previous, context);
    await registry.applyRefresh(plan.replacements, context);
    await registry.applyRefresh(plan.replacements, context);
    expect(await adapter.queryHooks()).toBe('EXACT');
    expect(JSON.parse(readFileSync(definition.path, 'utf8')).theme).toBe('preserve');
  });
  it('refreshes the Hermes entry before its existing native enable and query owners run', async () => {
    const calls: string[] = [];
    const runner: HermesCliRunner = {
      run: async ({ args }) => {
        calls.push(args.join(' '));
        if (args[1] === 'list')
          return {
            output: JSON.stringify([{ name: 'sapilume', status: 'enabled', source: 'user', version: '1.0.0', description: 'Sapilume' }]),
            error: null,
          };
        if (args[1] !== 'enable') throw new Error('unexpected native mutation');
        return { output: 'ok', error: null };
      },
    };
    const { layout, managed, context, registry } = fixture(runner);
    const adapter = new HermesPluginInstaller(
      layout.hermesHome,
      {
        nodePath: managed.nodePath,
        bridgeMainPath: managed.assets['hermes-connector/main.js'],
        dataDir: managed.dataDir,
        installationIdPath:
          process.platform === 'win32' ? managed.hermesInstallationIdPath : join(layout.hermesHome, 'plugins', 'sapilume', 'sapilume-installation-id'),
        installationId: context.installationId,
      },
      { runner },
    );
    const next = adapter.pluginDefinition();
    const before = { ...next, files: next.files.map((file, index) => ({ ...file, content: index === 1 ? '# earlier authenticated entry\n' : file.content })) };
    for (const file of before.files) {
      mkdirSync(dirname(file.path), { recursive: true });
      writeFileSync(file.path, file.content);
    }
    const expected = await registry.plan(context);
    const old = expected.map((effect) => (effect.kind === 'hermes-plugin' ? { ...effect, definitionDigest: digest(before) } : effect));
    const plan = await registry.prepareRefresh(old, context);
    await registry.applyRefresh(plan.replacements, context);
    for (const file of next.files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
    expect(calls).toContain('plugins enable sapilume --no-allow-tool-override');
    expect(await adapter.queryPluginDefinition()).toBe(true);
  });
});
