import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, expect, it, vi } from 'vitest';
import { CodexAppServerClient } from './codex-app-server-client.js';
import { ProcessCodexCliRunner } from './codex-cli-process.js';
import { codexMarketplaceConfigurationSchema } from './codex-marketplace-configuration.js';
import { createCodexPlatformPolicy } from './codex-platform-policy.js';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('restores actual official marketplace metadata through the native configuration API without changing unrelated settings', { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-marketplace-api-'));
  roots.push(root);
  const home = join(root, 'profile');
  const marketplace = join(root, 'local marketplace');
  const config = join(home, 'config.toml');
  mkdirSync(home);
  mkdirSync(join(marketplace, '.agents', 'plugins'), { recursive: true });
  writeFileSync(join(marketplace, '.agents', 'plugins', 'marketplace.json'), JSON.stringify({ name: 'sapilume-local', plugins: [] }));
  // This fixture only calls plugin/configuration APIs. Credentials remain in
  // its empty file store; it never starts a model turn or opens the Keychain.
  writeFileSync(config, 'cli_auth_credentials_store = "file"\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n');
  vi.stubEnv('OPENAI_API_KEY', undefined);
  vi.stubEnv('CODEX_API_KEY', undefined);

  const registration = () => {
    const table = parse(readFileSync(config, 'utf8'))['marketplaces'];
    if (table === undefined) return null;
    if (table === null || typeof table !== 'object' || Array.isArray(table)) throw new Error('Marketplace table missing');
    const value = Reflect.get(table, 'sapilume-local');
    return value === undefined ? null : codexMarketplaceConfigurationSchema.parse(value);
  };
  const cli = new ProcessCodexCliRunner(15_000);
  await cli.run(['plugin', 'marketplace', 'add', marketplace], home);
  const original = registration();
  expect(original?.source_type).toBe('local');
  expect(original?.source).toEqual(expect.any(String));
  if (original === null) throw new Error('Official registration was not created');
  await cli.run(['plugin', 'marketplace', 'remove', 'sapilume-local'], home);
  expect(registration()).toBeNull();

  const client = new CodexAppServerClient({ codexHome: home, processLifecycle: createCodexPlatformPolicy().processLifecycle });
  const restore = (value: typeof original) =>
    client.restoreMarketplaceConfiguration({ value, signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 });
  await restore(original);
  expect(registration()).toEqual(original);
  expect(parse(readFileSync(config, 'utf8'))).toMatchObject({
    cli_auth_credentials_store: 'file',
    analytics: { enabled: false },
    feedback: { enabled: false },
  });
  const restored = readFileSync(config);
  const mtimeNs = statSync(config, { bigint: true }).mtimeNs;
  await restore(original);
  expect(readFileSync(config)).toEqual(restored);
  expect(statSync(config, { bigint: true }).mtimeNs).toBe(mtimeNs);
  await expect(restore({ ...original, source: join(root, 'foreign') })).rejects.toThrow('CODEX_MARKETPLACE_CONFIGURATION_CONFLICT');
  expect(readFileSync(config)).toEqual(restored);
  expect(statSync(config, { bigint: true }).mtimeNs).toBe(mtimeNs);
});
