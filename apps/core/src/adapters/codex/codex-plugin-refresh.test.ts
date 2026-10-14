import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { codexPluginTemplatesDir, defaultCodexBridgeMainPath } from '../../composition/paths.js';
import { CodexPluginInstaller } from './codex-plugin-installer.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-refresh-'));
  roots.push(root);
  const home = join(root, 'home');
  const marketplace = join(root, 'marketplace');
  const common = { templatesDir: codexPluginTemplatesDir, bridgeMainPath: defaultCodexBridgeMainPath, pluginVersion: '0.1.0' };
  const runner = {
    run: async (): Promise<string> => {
      throw new Error('refresh must retain registration');
    },
  };
  const previous = new CodexPluginInstaller({ ...common, nodePath: join(root, 'earlier-node') }, runner);
  const current = new CodexPluginInstaller({ ...common, nodePath: process.execPath }, runner);
  previous.renderMarketplace(marketplace);
  const before = previous.marketplaceDefinition(marketplace);
  const cache = join(home, 'plugins', 'cache', 'sapilume-local', 'sapilume', '0.1.0');
  cpSync(join(marketplace, 'plugins', 'sapilume'), cache, { recursive: true });
  mkdirSync(home, { recursive: true });
  const config =
    `[marketplaces.sapilume-local]\nsource_type = "local"\nsource = ${JSON.stringify(realpathSync.native(marketplace))}\n` +
    '[plugins."sapilume@sapilume-local"]\nenabled = false\n';
  writeFileSync(join(home, 'config.toml'), config);
  return { home, marketplace, cache, before, current, config };
}

describe('Codex receipt authenticated definition refresh', () => {
  it('refreshes the marketplace and cache idempotently while preserving disabled configuration', async () => {
    const input = fixture();
    await input.current.refreshMarketplaceDefinition(input.home, input.marketplace, input.before);
    await input.current.refreshMarketplaceDefinition(input.home, input.marketplace, input.before);
    const next = input.current.marketplaceDefinition(input.marketplace);
    for (const file of next.files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
    expect(JSON.parse(readFileSync(join(input.cache, 'hooks', 'hooks.json'), 'utf8'))).toEqual(
      JSON.parse(next.files.find(({ path }) => path.endsWith(join('hooks', 'hooks.json')))!.content),
    );
    expect(readFileSync(join(input.home, 'config.toml'), 'utf8')).toBe(input.config);
  });

  it('rejects a foreign cached file before changing any marketplace bytes', async () => {
    const input = fixture();
    writeFileSync(join(input.cache, '.mcp.json'), '{}');
    await expect(input.current.refreshMarketplaceDefinition(input.home, input.marketplace, input.before)).rejects.toThrow(/outside this refresh/u);
    for (const file of input.before.files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
    expect(readFileSync(join(input.home, 'config.toml'), 'utf8')).toBe(input.config);
  });
});
