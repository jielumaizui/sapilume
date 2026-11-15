import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  paths: [] as string[],
  seedCloseFailure: undefined as { value: unknown } | undefined,
  coreCloseFailure: undefined as { value: unknown } | undefined,
  startFailure: undefined as { value: unknown } | undefined,
  setupFailure: new Error('fixture setup failed'),
  close: vi.fn(),
}));
vi.mock('../../../scripts/core-chain-native-identity.mjs', () => ({ verifyPerformanceNativeBeforeSeed: () => undefined }));
vi.mock('../src/adapters/sqlite/migrations.js', () => ({ runMigrations: () => undefined }));
vi.mock('../src/test-support/core-start-fixture.js', () => ({ freePort: async () => 12345 }));
vi.mock('../src/composition/database-platform-policy.js', () => ({
  openDatabase: (path: string) => {
    state.paths.push(dirname(path));
    process.env['SAPILUME_PERF_OUTPUT'] = join(dirname(path), 'measurement');
    return {
      pragmaValue: (key: string) => (key === 'page_size' ? 4096 : 0),
      exec: () => undefined,
      run: () => undefined,
      close: () => {
        if (state.seedCloseFailure) throw state.seedCloseFailure.value;
      },
    };
  },
}));
vi.mock('../dist/composition/root.js', () => ({
  startCore: async () => {
    if (state.startFailure) throw state.startFailure.value;
    return {
      close: state.close,
      stack: {
        db: {
          pragmaValue: (key: string) =>
            ({ page_size: 4096, cache_size: -65536, journal_mode: 'wal', synchronous: 2, mmap_size: 0, wal_autocheckpoint: 3072 })[key],
        },
        durableWorkRunner: {
          stop: async () => {
            throw state.setupFailure;
          },
        },
      },
    };
  },
}));

import { createPerformanceCore } from './core-chain-performance-fixture.js';

beforeEach(() => {
  state.seedCloseFailure = undefined;
  state.coreCloseFailure = undefined;
  state.startFailure = undefined;
  state.close.mockReset().mockImplementation(async () => {
    if (state.coreCloseFailure) throw state.coreCloseFailure.value;
  });
  vi.stubEnv('SAPILUME_S08_PAGE_SIZE', '4096');
  // Geometry evidence stays inside the isolated directory and is removed below.
  vi.stubEnv('SAPILUME_PERF_OUTPUT', 'set-by-isolated-fixture');
});
afterEach(() => {
  for (const path of state.paths.splice(0)) rmSync(path, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it('removes a failed setup only after its Core close succeeds', async () => {
  await expect(createPerformanceCore()).rejects.toThrow();
  expect(state.close).toHaveBeenCalledOnce();
  expect(existsSync(state.paths[0]!)).toBe(false);
});

it.each([undefined, null, new Error('close failed')])('keeps the data directory when Core close rejects with %s', async (value) => {
  state.coreCloseFailure = { value };
  await expect(createPerformanceCore()).rejects.toMatchObject({ errors: expect.arrayContaining([value]) });
  expect(state.close).toHaveBeenCalledOnce();
  expect(existsSync(state.paths[0]!)).toBe(true);
});

it('retains the seed directory when its database close is unconfirmed', async () => {
  state.seedCloseFailure = { value: new Error('seed close failed') };
  await expect(createPerformanceCore()).rejects.toThrow('seed close failed');
  expect(state.close).not.toHaveBeenCalled();
  expect(existsSync(state.paths[0]!)).toBe(true);
});

it('retains startup evidence when startCore rejects before handing back ownership', async () => {
  state.startFailure = { value: new Error('start failed before ownership return') };
  await expect(createPerformanceCore()).rejects.toThrow('start failed');
  expect(state.close).not.toHaveBeenCalled();
  expect(existsSync(state.paths[0]!)).toBe(true);
});
