import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPOSITORY_ROOT = resolve(import.meta.dirname, '../../../..');
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mjs']);
const PRODUCTION_FILE_LIMIT = 800;
const VALIDATION_FILE_LIMIT = 800;

/**
 * Exact current ratchets for cohesive validation owners which still need a
 * dedicated refactor slice. Equality is intentional: growth and shrinkage
 * both require this reviewed denominator to move with the file.
 */
const VALIDATION_RATCHETS = new Map<string, { lines: number; reason: string }>([
  ['apps/core/src/modules/source-evidence/source-conversation-history.test.ts', {
    lines: 1_212,
    reason: 'one history import state machine matrix covers paging, fidelity, deadlines and cancellation',
  }],
  ['apps/control-center/src/api/vertical-clients.test.ts', {
    lines: 1_135,
    reason: 'one typed HTTP client conformance matrix validates the shared transport failure algebra',
  }],
  ['apps/core/src/adapters/sqlite/global-source-directory.test.ts', {
    lines: 1_085,
    reason: 'one directory reconciliation owner matrix covers ScanCut, identity drift and terminal outcomes',
  }],
  ['apps/core/src/composition/root.test.ts', {
    lines: 1_032,
    reason: 'one root composition lifecycle matrix proves startup, shutdown, restore and credential ownership',
  }],
  ['apps/core/performance/p1-global-source.test.ts', {
    lines: 1_017,
    reason: 'one fixed Source performance corpus shares expensive setup and paired source/cascade mutations',
  }],
  ['apps/core/src/support/read-models/global-read-models.test.ts', {
    lines: 1_002,
    reason: 'one read-model maintenance transaction matrix covers all projections under the same owner loop',
  }],
  ['tests/e2e/f1-cognition-loop.spec.ts', {
    lines: 1_032,
    reason: 'one browser cognition loop proves the continuous import, model, workshop, context and deletion journey',
  }],
  ['apps/core/src/composition/export-composer.test.ts', {
    lines: 983,
    reason: 'one export state machine matrix shares staging, cancellation, publication and recovery fixtures',
  }],
  ['apps/core/src/composition/installer.test.ts', {
    lines: 903,
    reason: 'one installer transaction matrix shares the external-change inventory and rollback fixture owner',
  }],
  ['apps/core/src/adapters/cognition-model/openai-compatible-adapter.test.ts', {
    lines: 901,
    reason: 'one remote adapter protocol matrix covers streaming, byte limits, retries and typed failures',
  }],
]);

function repositorySourceFiles(): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      if (['dist', 'node_modules', 'test-results'].includes(entry)) continue;
      const path = resolve(directory, entry);
      if (statSync(path).isDirectory()) visit(path);
      else if (SOURCE_EXTENSIONS.has(extname(path))) files.push(path);
    }
  };
  for (const root of ['apps', 'packages', 'scripts', 'tests']) visit(resolve(REPOSITORY_ROOT, root));
  return files;
}

function lineCount(text: string): number {
  if (text === '') return 0;
  return (text.match(/\n/g)?.length ?? 0) + (text.endsWith('\n') ? 0 : 1);
}

function isValidationPath(path: string): boolean {
  return path.startsWith('scripts/') || path.startsWith('tests/') ||
    path.includes('/performance/') || /\.(?:test|spec)\.[^.]+$/.test(path);
}

function validateSizeBudgets(files: ReadonlyMap<string, number>): string[] {
  const violations: string[] = [];
  const seenRatchets = new Set<string>();
  for (const [path, lines] of files) {
    if (isValidationPath(path)) {
      const ratchet = VALIDATION_RATCHETS.get(path);
      if (ratchet !== undefined) {
        seenRatchets.add(path);
        if (ratchet.reason.length < 60) violations.push(`${path}: reason is not auditable`);
        if (lines !== ratchet.lines) violations.push(`${path}: ${lines} != exact ratchet ${ratchet.lines}`);
      } else if (lines > VALIDATION_FILE_LIMIT) {
        violations.push(`${path}: ${lines} > validation limit ${VALIDATION_FILE_LIMIT}`);
      }
    } else if (lines > PRODUCTION_FILE_LIMIT) {
      violations.push(`${path}: ${lines} > production limit ${PRODUCTION_FILE_LIMIT}`);
    }
  }
  for (const path of VALIDATION_RATCHETS.keys()) {
    if (!seenRatchets.has(path)) violations.push(`${path}: stale validation ratchet`);
  }
  return violations;
}

describe('repository source size architecture', () => {
  it('keeps production, tests and scripts within current reviewed ratchets', () => {
    const files = new Map(repositorySourceFiles().map((path) => [
      relative(REPOSITORY_ROOT, path),
      lineCount(readFileSync(path, 'utf8')),
    ]));
    expect(validateSizeBudgets(files)).toEqual([]);
  });

  it('rejects production growth plus validation growth, shrinkage and stale ratchets', () => {
    const exact = new Map([...VALIDATION_RATCHETS].map(([path, ratchet]) => [path, ratchet.lines]));
    expect(validateSizeBudgets(exact)).toEqual([]);
    expect(validateSizeBudgets(new Map([...exact, ['apps/core/src/new-owner.ts', 801]]))).toContain(
      'apps/core/src/new-owner.ts: 801 > production limit 800',
    );
    const [ratchetedPath, ratchet] = VALIDATION_RATCHETS.entries().next().value!;
    expect(validateSizeBudgets(new Map([...exact, [ratchetedPath, ratchet.lines + 1]]))).toContain(
      `${ratchetedPath}: ${ratchet.lines + 1} != exact ratchet ${ratchet.lines}`,
    );
    expect(validateSizeBudgets(new Map([...exact, [ratchetedPath, ratchet.lines - 1]]))).toContain(
      `${ratchetedPath}: ${ratchet.lines - 1} != exact ratchet ${ratchet.lines}`,
    );
    exact.delete(ratchetedPath);
    expect(validateSizeBudgets(exact)).toContain(`${ratchetedPath}: stale validation ratchet`);
  });
});
