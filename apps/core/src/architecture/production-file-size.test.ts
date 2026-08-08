import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPOSITORY_ROOT = resolve(import.meta.dirname, '../../../..');
const DEFAULT_PRODUCTION_FILE_LIMIT = 1_000;

/**
 * Audited single-responsibility exceptions. Their exact current ceiling is a
 * ratchet, not spare capacity: a change must either shrink/split the file or
 * update this review evidence with a new architectural reason.
 */
const AUDITED_EXCEPTIONS = new Map<string, { maxLines: number; reason: string }>([
  [
    'apps/core/src/modules/source-evidence/source-evidence.ts',
    {
      maxLines: 1_378,
      reason: 'one SourceEvidence aggregate owner keeps content verification and deletion-barrier reads together',
    },
  ],
  [
    'apps/core/src/gateway/local-agent-gateway/local-agent-gateway.ts',
    {
      maxLines: 1_345,
      reason: 'one stateful Connector protocol boundary owns handshake, event inbox and binding authentication',
    },
  ],
  [
    'apps/core/src/adapters/sqlite/data-lifecycle-repository.ts',
    {
      maxLines: 1_335,
      reason: 'one SQLite transaction adapter owns the tightly-coupled permission, tombstone and lifecycle operation tables',
    },
  ],
  [
    'apps/core/src/modules/data-lifecycle/data-lifecycle.ts',
    {
      maxLines: 1_124,
      reason: 'one DataLifecycle state machine owns grant epochs, delete barriers and participant receipts',
    },
  ],
  [
    'apps/core/src/adapters/sqlite/backup-restore-support.ts',
    {
      maxLines: 1_104,
      reason: 'one offline restore support boundary validates and switches the complete SQLite artifact atomically',
    },
  ],
  [
    'apps/core/src/adapters/sqlite/source-evidence-repository.ts',
    {
      maxLines: 1_009,
      reason: 'one SQLite adapter preserves Source, revision, evidence and span writes in the same aggregate transaction',
    },
  ],
]);

function productionTypeScriptFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      if (entry === 'dist' || entry === 'node_modules' || entry === 'test-results') continue;
      const path = resolve(directory, entry);
      if (statSync(path).isDirectory()) {
        visit(path);
        continue;
      }
      if (!['.ts', '.tsx'].includes(extname(path))) continue;
      if (/\.(?:test|spec)\.[^.]+$/.test(path)) continue;
      files.push(path);
    }
  };
  visit(resolve(root, 'apps'));
  visit(resolve(root, 'packages'));
  return files;
}

function lineCount(path: string): number {
  return readFileSync(path, 'utf8').match(/\n/g)?.length ?? 0;
}

describe('production module size architecture', () => {
  it('keeps production files below 1,000 lines or at an exact audited ratchet', () => {
    const seenExceptions = new Set<string>();
    const violations: string[] = [];
    for (const path of productionTypeScriptFiles(REPOSITORY_ROOT)) {
      const repositoryPath = relative(REPOSITORY_ROOT, path);
      const lines = lineCount(path);
      const exception = AUDITED_EXCEPTIONS.get(repositoryPath);
      if (exception !== undefined) {
        seenExceptions.add(repositoryPath);
        if (exception.reason.length < 40) violations.push(`${repositoryPath}: reason is not auditable`);
        if (lines > exception.maxLines) {
          violations.push(`${repositoryPath}: ${lines} > audited ceiling ${exception.maxLines}`);
        }
        continue;
      }
      if (lines > DEFAULT_PRODUCTION_FILE_LIMIT) {
        violations.push(`${repositoryPath}: ${lines} > ${DEFAULT_PRODUCTION_FILE_LIMIT}`);
      }
    }
    for (const exception of AUDITED_EXCEPTIONS.keys()) {
      if (!seenExceptions.has(exception)) violations.push(`${exception}: stale exception`);
    }
    expect(violations).toEqual([]);
  });
});
