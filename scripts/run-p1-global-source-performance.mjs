import { spawnSync } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { packageManagerCommand } from './package-manager-command.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..');
const pnpmEntrypoint = process.env.npm_execpath;
if (typeof pnpmEntrypoint !== 'string' || !isAbsolute(pnpmEntrypoint)) {
  throw new Error('P1_GLOBAL_SOURCE_PERFORMANCE_PNPM_ENTRYPOINT_MISSING');
}

let exitCode = 0;
for (const performanceCase of ['source', 'cascade']) {
  const result = spawnSync(
    ...packageManagerCommand(
      ['--filter', '@sapilume/core', 'exec', 'vitest', 'run', '--config', 'vitest.performance.config.ts', 'performance/p1-global-source.test.ts'],
      pnpmEntrypoint,
    ),
    {
      cwd: repositoryRoot,
      env: { ...process.env, SAPILUME_SOURCE_PERFORMANCE_CASE: performanceCase },
      stdio: 'inherit',
    },
  );
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) exitCode = result.status ?? 1;
}
process.exitCode = exitCode;
