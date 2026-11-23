import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CognitionStateCorrupt,
  createGlobalCognitionTestHarness,
  insertFinalRevision,
  sourceDeletionSnapshot,
} from '../../test-support/global-cognition-test-support.js';

const harness = createGlobalCognitionTestHarness();
afterEach(() => {
  vi.restoreAllMocks();
  harness.cleanup();
});

function canonicalDigest(heads: readonly (readonly [string, string])[]): string {
  const ordered = [...heads].sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  const fields = ordered.flatMap((head) =>
    head.flatMap((value) => {
      const text = Buffer.from(value, 'utf8');
      const size = text.byteLength;
      return [Buffer.from([size >>> 24, (size >>> 16) & 255, (size >>> 8) & 255, size & 255]), text];
    }),
  );
  return createHash('sha256').update(Buffer.concat(fields)).digest('hex');
}

it('preserves the canonical complete head digest across UTF-8, embedded nulls and long fields', () => {
  const { database, repository } = harness.setup();
  const headScan = vi.spyOn(database, 'iterate');
  expect(repository.cognitionHeadIdentity()).toMatchObject({ activeHeadCount: 0, currentHeadDigest: canonicalDigest([]) });
  const headSql = headScan.mock.calls[0]![0];
  const plan = database
    .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${headSql}`)
    .map(({ detail }) => detail)
    .join('\n');
  expect(plan).not.toMatch(/USE TEMP B-TREE/u);
  expect(plan).toContain('COVERING INDEX cg_cognitions_active_heads');
  const heads: Array<readonly [string, string]> = [
    ['a', 'bc'],
    ['ab', 'c'],
    ['nul\0head', '版🙂本\0end'],
    ['边界🙂', 'é界🙂'],
    ['x'.repeat(65_531), 'long-ascii-one'],
    ['y'.repeat(65_532), 'long-ascii-two'],
    ['z'.repeat(65_533), 'long-ascii-three'],
    ['long-utf8', '界'.repeat(40_000)],
    ...Array.from({ length: 1_024 }, (_, index): readonly [string, string] => [`head-${index}-${'c'.repeat(48)}`, `revision-${index}-${'r'.repeat(48)}`]),
  ];
  database.transaction(() => {
    for (const [cognitionId, revisionId] of [...heads].reverse()) insertFinalRevision(repository, cognitionId, revisionId, 'WorldClaim');
  });
  const identity = repository.cognitionHeadIdentity();
  expect(identity.activeHeadCount).toBe(heads.length);
  expect(identity.currentHeadDigest).toBe(canonicalDigest(heads));
  expect(repository.cognitionHeadIdentity()).toBe(identity);

  const snapshot = sourceDeletionSnapshot(repository, ['source-revision-1']);
  repository.retractExclusiveSourceCognitions({
    operationId: 'operation-1',
    sourceId: 'source-1',
    items: snapshot.items.filter(({ cognitionId }) => cognitionId === 'a'),
    createdAtMs: 3,
  });
  const changed = repository.cognitionHeadIdentity();
  expect(changed.watermark).toBeGreaterThan(identity.watermark);
  expect(changed.activeHeadCount).toBe(heads.length - 1);
  expect(changed.currentHeadDigest).toBe(canonicalDigest(heads.filter(([id]) => id !== 'a')));
  expect(changed.currentHeadDigest).not.toBe(identity.currentHeadDigest);
});

it('does not publish or reuse a digest when the canonical active-head count is corrupt', () => {
  const { database, repository } = harness.setup();
  insertFinalRevision(repository, 'cognition', 'revision', 'WorldClaim');
  const identity = repository.cognitionHeadIdentity();
  database.run('UPDATE cg_owner_state SET active_head_count = active_head_count + 1 WHERE owner_id = 1');
  expect(() => repository.cognitionHeadIdentity()).toThrow(CognitionStateCorrupt);
  database.run('UPDATE cg_owner_state SET active_head_count = active_head_count - 1 WHERE owner_id = 1');
  expect(repository.cognitionHeadIdentity()).toBe(identity);
});
