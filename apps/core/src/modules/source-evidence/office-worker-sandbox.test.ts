import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { officeWorkerLaunch } from './office-worker-sandbox.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-office-launch-'));
  roots.push(root);
  const packageRoot = join(root, 'parser package');
  const dist = join(packageRoot, 'dist');
  const entry = join(dist, 'worker', 'entry.js');
  const modules = join(packageRoot, 'node_modules');
  const staging = join(root, 'staging');
  mkdirSync(join(dist, 'worker'), { recursive: true });
  mkdirSync(modules);
  mkdirSync(staging);
  writeFileSync(join(packageRoot, 'package.json'), '{}');
  writeFileSync(entry, '');
  return { root, packageRoot, dist, entry, modules, staging };
}

it('derives parser read permissions from its entry and restricts writes to staging', () => {
  const f = fixture();
  const launch = officeWorkerLaunch(f.entry, f.staging, 128);
  const nodeArgs = launch.execArgv.slice(process.platform === 'darwin' ? 3 : 0);
  expect(nodeArgs).toEqual(
    expect.arrayContaining([
      '--max-old-space-size=128',
      '--permission',
      `--allow-fs-read=${f.entry}`,
      `--allow-fs-read=${f.dist}`,
      `--allow-fs-read=${join(f.packageRoot, 'package.json')}`,
      `--allow-fs-read=${f.modules}`,
      `--allow-fs-read=${f.staging}`,
    ]),
  );
  expect(nodeArgs.filter((arg) => arg.startsWith('--allow-fs-write='))).toEqual(
    [...new Set([f.staging, realpathSync(f.staging)])].map((path) => `--allow-fs-write=${path}`),
  );
  for (const permission of ['--allow-fs-read=*', '--allow-fs-write=*', '--allow-child-process', '--allow-addons']) {
    expect(nodeArgs).not.toContain(permission);
  }
  expect(launch.execPath).toBe(process.platform === 'darwin' ? '/usr/bin/sandbox-exec' : process.execPath);
  expect(launch.env).toEqual({
    LANG: 'C',
    NODE_ENV: 'production',
    OPENSSL_CONF: '/dev/null',
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    SAPILUME_OFFICE_STAGING_DIR: f.staging,
  });
});

it('grants only the requested staging alias and its resolved target', () => {
  const f = fixture();
  const alias = join(f.root, 'staging alias');
  symlinkSync(f.staging, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const launch = officeWorkerLaunch(f.entry, alias, 96);
  const writes = launch.execArgv.filter((arg) => arg.startsWith('--allow-fs-write='));
  expect(writes).toEqual([alias, realpathSync(alias)].map((path) => `--allow-fs-write=${path}`));
  expect(launch.execArgv).toContain('--max-old-space-size=96');
  expect(launch.execArgv).toContain(`--allow-fs-read=${alias}`);
  expect(launch.execArgv).toContain(`--allow-fs-read=${realpathSync(alias)}`);
  expect(launch.env.SAPILUME_OFFICE_STAGING_DIR).toBe(alias);
});
