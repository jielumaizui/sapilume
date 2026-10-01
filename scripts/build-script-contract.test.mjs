import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts;
const coreScripts = JSON.parse(readFileSync(new URL('../apps/core/package.json', import.meta.url), 'utf8')).scripts;
const coreVitestConfig = readFileSync(new URL('../apps/core/vitest.config.ts', import.meta.url), 'utf8');
const webPerformanceConfig = readFileSync(new URL('../playwright.performance.config.ts', import.meta.url), 'utf8');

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

test('P4 through P6 performance use the existing root and browser gates without dropping earlier leaves', () => {
  assert.equal(
    scripts['test:performance:p4-evolution'],
    'pnpm build && pnpm --filter @sapilume/core exec vitest run --config vitest.performance.config.ts performance/p4-evolution.test.ts',
  );
  assert.deepEqual(scripts['test:performance'].split(' && '), [
    'node scripts/check-root-test-prerequisites.mjs performance',
    'pnpm test:performance:p1-global',
    'pnpm test:performance:p2-consolidation',
    'pnpm test:performance:p2-hybrid',
    'pnpm test:performance:p2-quality',
    'pnpm test:performance:p2-evidence-answer',
    'pnpm test:performance:p2-agents',
    'pnpm test:performance:p3-run',
    'pnpm test:performance:p4-evolution',
    'pnpm test:performance:p5-judgment-evidence',
    'pnpm test:performance:p6-problem-action',
    'pnpm test:performance:p2-platform-reliability',
  ]);
  assert.match(webPerformanceConfig, /testDir: '\.\/tests\/performance'/u);
  assert.doesNotMatch(webPerformanceConfig, /testMatch/u);
});
