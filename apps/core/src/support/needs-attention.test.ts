import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { NeedsAttention, NeedsAttentionCursorInvalid } from './needs-attention.js';
import { productionResourceCleanupPolicy } from './resource-cleanup.js';

describe('NeedsAttention owner-state synchronization', () => {
  let dir: string;
  let db: SqliteDatabase;
  let needsAttention: NeedsAttention;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-needs-attention-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    needsAttention = new NeedsAttention(db);
  });

  afterEach(() => {
    productionResourceCleanupPolicy.run('needs attention fixture cleanup failed', [() => db.close(), () => rmSync(dir, { recursive: true, force: true })]);
  });

  it('preserves a dismissal until authoritative detail changes, then resolves on recovery', () => {
    needsAttention.synchronize('CONNECTOR_EVENT_FAILED', 'codex', 'one failed event');
    const issue = needsAttention.pageOpen().issues[0];
    expect(issue).toMatchObject({
      code: 'CONNECTOR_EVENT_FAILED',
      objectKey: 'codex',
      detail: 'one failed event',
    });
    expect(needsAttention.dismiss(issue?.issueId as string)).toBe(true);

    needsAttention.synchronize('CONNECTOR_EVENT_FAILED', 'codex', 'one failed event');
    expect(needsAttention.pageOpen().issues).toEqual([]);
    expect(db.get<{ state: string }>("SELECT state FROM app_needs_attention WHERE code = 'CONNECTOR_EVENT_FAILED' AND object_key = 'codex'")).toEqual({
      state: 'dismissed',
    });

    needsAttention.synchronize('CONNECTOR_EVENT_FAILED', 'codex', 'two failed events');
    expect(needsAttention.pageOpen().issues).toEqual([expect.objectContaining({ detail: 'two failed events' })]);

    needsAttention.synchronize('CONNECTOR_EVENT_FAILED', 'codex', null);
    expect(needsAttention.pageOpen().issues).toEqual([]);
    expect(db.get<{ state: string }>("SELECT state FROM app_needs_attention WHERE code = 'CONNECTOR_EVENT_FAILED' AND object_key = 'codex'")).toEqual({
      state: 'resolved',
    });
  });

  it('returns a stable bounded keyset page with an exact visible total', () => {
    for (let index = 0; index < 45; index += 1) {
      needsAttention.open('BACKGROUND_WORK_FAILED', `work-${index}`, `failure ${index}`);
    }
    needsAttention.synchronize('CONNECTOR_EVENT_FAILED', 'future', 'not active yet', Date.now() + 60_000);

    const first = needsAttention.pageOpen();
    const second = needsAttention.pageOpen({ cursor: first.nextCursor });
    const third = needsAttention.pageOpen({ cursor: second.nextCursor });
    const ids = [...first.issues, ...second.issues, ...third.issues].map((issue) => issue.issueId);

    expect([first.issues.length, second.issues.length, third.issues.length]).toEqual([20, 20, 5]);
    expect(first.totalCount).toBe(45);
    expect(second.totalCount).toBe(45);
    expect(third.totalCount).toBe(45);
    expect(new Set(ids).size).toBe(45);
    expect(third.nextCursor).toBeNull();
    expect(() => needsAttention.pageOpen({ cursor: `${first.nextCursor}x` })).toThrow(NeedsAttentionCursorInvalid);

    const decoded = JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8')) as Record<string, unknown>;
    const future = Buffer.from(
      JSON.stringify({
        ...decoded,
        observedAtMs: Date.now() + 60_000,
      }),
      'utf8',
    ).toString('base64url');
    expect(() => needsAttention.pageOpen({ cursor: future })).toThrow(NeedsAttentionCursorInvalid);

    needsAttention.synchronize('BACKGROUND_WORK_FAILED', 'work-0', 'failure 0');
    expect(needsAttention.pageOpen({ cursor: first.nextCursor }).issues).toHaveLength(20);

    needsAttention.open('BACKGROUND_WORK_FAILED', 'after-snapshot', 'later');
    expect(() => needsAttention.pageOpen({ cursor: first.nextCursor })).toThrow(NeedsAttentionCursorInvalid);
  });

  it('counts selected open issues across the complete projection, not one page', () => {
    for (let index = 0; index < 25; index += 1) {
      needsAttention.open('CONNECTOR_GAP', `gap-${index}`, `gap ${index}`);
    }
    needsAttention.open('BACKGROUND_WORK_FAILED', 'gap-0', 'different issue family');
    const gap = needsAttention.pageOpen({ limit: 50 }).issues.find((issue) => issue.code === 'CONNECTOR_GAP' && issue.objectKey === 'gap-0');
    expect(gap).toBeDefined();
    needsAttention.dismiss(gap!.issueId);

    expect(
      needsAttention.countOpen(
        'CONNECTOR_GAP',
        Array.from({ length: 25 }, (_, index) => `gap-${index}`),
      ),
    ).toBe(24);
    expect(needsAttention.countOpen('CONNECTOR_GAP', ['gap-1', 'gap-1', 'unknown'])).toBe(1);
    expect(needsAttention.countOpen('CONNECTOR_GAP', [])).toBe(0);
  });

  it('bounds user-facing summaries without hiding authoritative changes', () => {
    const firstDetail = `prefix-${'界'.repeat(2_000)}-one`;
    needsAttention.synchronize('CONNECTOR_EVENT_FAILED', 'large', firstDetail);
    const first = needsAttention.pageOpen().issues[0]!;
    expect(first).toBeDefined();
    expect(Buffer.byteLength(first.detail, 'utf8')).toBeLessThanOrEqual(1_536);
    expect(first.detail).toMatch(/detail sha256:[0-9a-f]{64}/);
    needsAttention.dismiss(first.issueId);

    needsAttention.synchronize('CONNECTOR_EVENT_FAILED', 'large', `${firstDetail}-changed`);
    expect(needsAttention.pageOpen().issues).toEqual([expect.objectContaining({ objectKey: 'large' })]);
  });

  it('returns a typed quality target instead of exposing its projection fingerprint', () => {
    const findingKey = 'a'.repeat(64);
    db.run(
      `INSERT INTO cg_quality_finding_versions
         (finding_key, finding_version, finding_kind, object_kind, object_id,
          cognition_ids_json, status, active_from_ms, condition_digest, detail_json,
          evaluated_at_ms)
       VALUES (?, 1, 'UNRESOLVED_CONFLICT', 'RELATION', 'relation-1', ?, 'OPEN', 0, ?, '{}', 1)`,
      findingKey,
      JSON.stringify(['cognition-1', 'cognition-2']),
      'b'.repeat(64),
    );
    db.run(`INSERT INTO cg_quality_finding_heads (finding_key, finding_version) VALUES (?, 1)`, findingKey);

    needsAttention.applyQualityFindingVersions([`${findingKey}:1`]);

    expect(needsAttention.pageOpen().issues).toEqual([
      expect.objectContaining({
        objectKey: findingKey,
        detail: 'UNRESOLVED_CONFLICT',
        target: {
          kind: 'COGNITION_QUALITY_FINDING',
          findingVersion: 1,
          findingKind: 'UNRESOLVED_CONFLICT',
          objectKind: 'RELATION',
          objectId: 'relation-1',
          cognitionIds: ['cognition-1', 'cognition-2'],
        },
      }),
    ]);
    expect(needsAttention.pageOpen().issues[0]?.detail).not.toContain('conditionDigest');
    expect(needsAttention.pageOpen().issues[0]?.detail).not.toContain('{');

    db.run(
      `INSERT INTO cg_quality_finding_versions
         (finding_key, finding_version, finding_kind, object_kind, object_id,
          cognition_ids_json, status, active_from_ms, condition_digest, detail_json,
          evaluated_at_ms)
       VALUES (?, 2, 'UNRESOLVED_CONFLICT', 'RELATION', 'relation-1', ?, 'RESOLVED', 0, ?, '{}', 2)`,
      findingKey,
      JSON.stringify(['cognition-1', 'cognition-2']),
      'c'.repeat(64),
    );
    db.run(`UPDATE cg_quality_finding_heads SET finding_version=2 WHERE finding_key=?`, findingKey);
    expect(needsAttention.pageOpen().issues[0]?.target?.findingVersion).toBe(1);
    needsAttention.applyQualityFindingVersions([`${findingKey}:2`]);
    expect(needsAttention.pageOpen().issues).toEqual([]);
  });
});
