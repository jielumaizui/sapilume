import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexPluginTemplatesDir, defaultCodexBridgeMainPath } from '../../composition/paths.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { CodexMarketplaceConfiguration } from './codex-marketplace-configuration.js';
import { createCodexPlatformPolicy } from './codex-platform-policy.js';
import { CodexPluginInstaller } from './codex-plugin-installer.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-marketplace-inverse-'));
  roots.push(root);
  const home = join(root, 'home');
  const marketplace = join(root, 'marketplace');
  const alias = join(root, 'source-alias');
  mkdirSync(home);
  const write = (configuration: CodexMarketplaceConfiguration | null) =>
    writeFileSync(
      join(home, 'config.toml'),
      stringify({ unrelated: 'retained', ...(configuration === null ? {} : { marketplaces: { 'sapilume-local': configuration } }) }),
    );
  const run = vi.fn(async (args: readonly string[]) => {
    expect(args).toEqual(['plugin', 'marketplace', 'remove', 'sapilume-local']);
    write(null);
    return '';
  });
  const restore = vi.fn(async (codexHome: string, value: CodexMarketplaceConfiguration) => {
    expect(codexHome).toBe(home);
    write(value);
  });
  const create = (port: typeof restore | null = restore) =>
    new CodexPluginInstaller(
      { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
      { run },
      createCodexPlatformPolicy('win32'),
      undefined,
      port ?? undefined,
    );
  const installer = create();
  // Arrange the already-published before tree; Windows native publication is a separate native-only denominator.
  for (const definition of installer.marketplaceDefinition(marketplace).files) {
    mkdirSync(dirname(definition.path), { recursive: true });
    writeFileSync(definition.path, definition.content);
  }
  symlinkSync(marketplace, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const original: CodexMarketplaceConfiguration = {
    source: alias,
    source_type: 'local',
    last_updated: 'saved-time',
  };
  write(original);
  return { home, marketplace, original, installer, create, write, restore, run };
}

// These exercise the actual Windows-policy owner with unchanged render files.
// Native Windows directory deletion/handle semantics remain in the Windows-only suites.
describe('Codex marketplace registration inverse through the actual installer owner', () => {
  it('restores the original missing-registration counterexample, all metadata and source alias; reentry is idempotent', async () => {
    const test = fixture();
    const before = await test.installer.captureMarketplaceState(test.home, test.marketplace);
    expect(JSON.parse(before)).toMatchObject({ schema: 'CODEX_MARKETPLACE_STATE_V2', configuration: test.original });
    await expect(test.installer.removeRetiredMarketplace(test.home, test.marketplace)).rejects.toThrow('registered from another root');
    expect(test.run).not.toHaveBeenCalled();
    await test.installer.removeRetiredMarketplace(test.home, test.original.source!);
    await test.installer.restoreMarketplaceState(test.home, test.marketplace, before);
    expect(await test.installer.captureMarketplaceState(test.home, test.marketplace)).toBe(before);
    expect(test.restore).toHaveBeenCalledExactlyOnceWith(test.home, test.original);
    expect(parse(readFileSync(join(test.home, 'config.toml'), 'utf8'))['unrelated']).toBe('retained');
    await test.create().restoreMarketplaceState(test.home, test.marketplace, before);
    expect(test.restore).toHaveBeenCalledTimes(1);
    expect(test.run).toHaveBeenCalledTimes(1);
  });

  it('keeps optional fields absent instead of supplying native defaults', async () => {
    const test = fixture();
    const original = { source: test.original.source! };
    test.write(original);
    const before = await test.installer.captureMarketplaceState(test.home, test.marketplace);
    test.write(null);
    await test.installer.restoreMarketplaceState(test.home, test.marketplace, before);
    expect(test.restore).toHaveBeenCalledExactlyOnceWith(test.home, original);
    expect(await test.installer.captureMarketplaceState(test.home, test.marketplace)).toBe(before);
  });

  it.each(['timestamp value', 'timestamp presence', 'source spelling', 'source type presence'] as const)(
    'rejects foreign %s changes before calling the public restoration port',
    async (field) => {
      const test = fixture();
      const before = await test.installer.captureMarketplaceState(test.home, test.marketplace);
      const foreign = { ...test.original };
      if (field === 'timestamp value') foreign.last_updated = 'foreign';
      if (field === 'timestamp presence') delete foreign.last_updated;
      if (field === 'source spelling') foreign.source = test.marketplace;
      if (field === 'source type presence') delete foreign.source_type;
      test.write(foreign);
      const current = await test.installer.captureMarketplaceState(test.home, test.marketplace);
      await expect(test.installer.restoreMarketplaceState(test.home, test.marketplace, before)).rejects.toThrow('changed outside');
      expect(await test.installer.captureMarketplaceState(test.home, test.marketplace)).toBe(current);
      expect(test.restore).not.toHaveBeenCalled();
      expect(test.run).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])('reenters after public-port failure, with mutation already applied=%s', async (applied) => {
    const test = fixture();
    const before = await test.installer.captureMarketplaceState(test.home, test.marketplace);
    test.write(null);
    const failure = new Error('injected public response loss');
    test.restore.mockImplementationOnce(async () => {
      if (applied) test.write(test.original);
      throw failure;
    });
    await expect(test.installer.restoreMarketplaceState(test.home, test.marketplace, before)).rejects.toThrow(failure);
    await test.create().restoreMarketplaceState(test.home, test.marketplace, before);
    expect(await test.installer.captureMarketplaceState(test.home, test.marketplace)).toBe(before);
    expect(test.restore).toHaveBeenCalledTimes(applied ? 1 : 2);
  });

  it('continues reading lawful V1 receipts but refuses to invent their missing original fields', async () => {
    const test = fixture();
    const current = JSON.parse(await test.installer.captureMarketplaceState(test.home, test.marketplace)) as {
      artifacts: Array<{ directories: number; files: number }>;
    };
    const legacy = `CODEX_MARKETPLACE_STATE_V1:1:${current.artifacts.map(({ directories, files }) => `${directories},${files}`).join(':')}`;
    await test.installer.restoreMarketplaceState(test.home, test.marketplace, legacy);
    test.write(null);
    await expect(test.installer.restoreMarketplaceState(test.home, test.marketplace, legacy)).rejects.toThrow('original marketplace registration is absent');
    expect(test.restore).not.toHaveBeenCalled();
  });

  it('refuses an unavailable public inverse before changing the existing render or registration', async () => {
    const test = fixture();
    const before = await test.installer.captureMarketplaceState(test.home, test.marketplace);
    test.write(null);
    const current = await test.installer.captureMarketplaceState(test.home, test.marketplace);
    await expect(test.create(null).restoreMarketplaceState(test.home, test.marketplace, before)).rejects.toThrow(
      'public marketplace configuration restoration is unavailable',
    );
    expect(await test.installer.captureMarketplaceState(test.home, test.marketplace)).toBe(current);
    expect(test.run).not.toHaveBeenCalled();
  });

  it.each(['unknown field', 'negative mask', 'missing parent', 'extra artifact', 'relative source', 'oversized state'] as const)(
    'rejects corrupt V2 prestate: %s before mutation',
    async (kind) => {
      const test = fixture();
      const before = await test.installer.captureMarketplaceState(test.home, test.marketplace);
      const saved = JSON.parse(before) as { configuration: Record<string, unknown>; artifacts: Array<{ directories: number; files: number }> };
      if (kind === 'unknown field') saved.configuration['ref'] = 'foreign';
      if (kind === 'negative mask') saved.artifacts[0]!.directories = -1;
      if (kind === 'missing parent') saved.artifacts[0] = { directories: 2, files: 0 };
      if (kind === 'extra artifact') saved.artifacts.push({ directories: 0, files: 0 });
      if (kind === 'relative source') saved.configuration['source'] = 'relative-root';
      if (kind === 'oversized state') saved.configuration['last_updated'] = 'x'.repeat(6 * 1024 * 1024 + 4096);
      const invalid = kind === 'negative mask' ? JSON.stringify(saved) : canonicalJsonScj1(saved, (detail) => new Error(detail));
      await expect(test.installer.restoreMarketplaceState(test.home, test.marketplace, invalid)).rejects.toThrow();
      expect(await test.installer.captureMarketplaceState(test.home, test.marketplace)).toBe(before);
      expect(test.restore).not.toHaveBeenCalled();
      expect(test.run).not.toHaveBeenCalled();
    },
  );

  it('rejects a forged foreign before source without invoking the public port', async () => {
    const test = fixture();
    const before = await test.installer.captureMarketplaceState(test.home, test.marketplace);
    const saved = JSON.parse(before) as { configuration: CodexMarketplaceConfiguration };
    saved.configuration.source = test.home;
    const foreign = canonicalJsonScj1(saved, (detail) => new Error(detail));
    test.write(null);
    const current = await test.installer.captureMarketplaceState(test.home, test.marketplace);
    await expect(test.installer.restoreMarketplaceState(test.home, test.marketplace, foreign)).rejects.toThrow();
    expect(await test.installer.captureMarketplaceState(test.home, test.marketplace)).toBe(current);
    expect(test.restore).not.toHaveBeenCalled();
  });
});
