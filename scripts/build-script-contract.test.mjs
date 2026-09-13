import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts;
const coreScripts = JSON.parse(readFileSync(new URL('../apps/core/package.json', import.meta.url), 'utf8')).scripts;
const coreVitestConfig = readFileSync(new URL('../apps/core/vitest.config.ts', import.meta.url), 'utf8');

test('installed browser gates publish the verified stable runtime after the clean build', () => {
  assert.equal(scripts['test:e2e'], 'pnpm build && pnpm build:stable-runtime && playwright test');
  assert.equal(
    scripts['test:performance:p1-global:web'],
    'pnpm build && pnpm build:stable-runtime && playwright test --config playwright.performance.config.ts',
  );
});

test('Core coverage bounds worker contention without shrinking its test denominator', () => {
  assert.equal(coreScripts['test:coverage'], 'vitest run --coverage --maxWorkers=2');
});

test('Core regular tests mirror the formal worker bound without widening deadlines', () => {
  assert.match(coreVitestConfig, /maxWorkers: 2/u);
  assert.doesNotMatch(coreVitestConfig, /testTimeout|retry|passWithNoTests/u);
});
