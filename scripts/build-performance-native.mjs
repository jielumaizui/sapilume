import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repositoryRoot = resolve(import.meta.dirname, '..');
const coreRoot = join(repositoryRoot, 'apps', 'core');
const nativeRoot = join(coreRoot, 'performance', 'native');

function resolveNodeGyp() {
  return createRequire(join(coreRoot, 'package.json')).resolve('node-gyp/bin/node-gyp.js');
}

export function buildPerformanceNative({ platform = process.platform, resolveTool = resolveNodeGyp, run = spawnSync } = {}) {
  if (platform !== 'darwin' && platform !== 'win32') return;
  const result = run(process.execPath, [resolveTool(), 'rebuild', '--directory', nativeRoot], {
    cwd: repositoryRoot,
    env: process.env,
    stdio: 'inherit',
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`PERFORMANCE_NATIVE_BUILD_FAILED: exit=${result.status}, signal=${result.signal ?? null}`);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) buildPerformanceNative();
