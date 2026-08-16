import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../sqlite/database.js';
import { runMigrations } from '../sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { ActivityLog } from '../../support/activity-log.js';
import { NeedsAttention } from '../../support/needs-attention.js';
import { materializeGapMarkers } from './codex-v13-gap-projection.js';

describe('materializeGapMarkers', () => {
  let dir: string;
  let db: SqliteDatabase;
  let needsAttention: NeedsAttention;
  let activityLog: ActivityLog;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-gap-projection-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    needsAttention = new NeedsAttention(db);
    activityLog = new ActivityLog(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function writeMarkers(lines: string[]): void {
    writeFileSync(join(dir, 'platform-diagnostics.jsonl'), lines.join('\n') + '\n');
  }

  it('opens one aggregated issue and clears the source log', () => {
    writeMarkers([
      JSON.stringify({ markerId: 'marker-1', atMs: 1, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }),
      JSON.stringify({ markerId: 'marker-2', atMs: 2, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }),
      JSON.stringify({ markerId: 'marker-3', atMs: 3, eventKind: 'ASSISTANT_STOP_OBSERVED', errorCode: 'CAPTURE_BACKPRESSURE' }),
    ]);

    const count = materializeGapMarkers(dir, db, needsAttention, activityLog);

    expect(count).toBe(3);
    const issues = needsAttention.pageOpen({ limit: 50 }).issues;
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'CONNECTOR_GAP' });
    expect(issues[0]?.detail).toContain('CORE_UNREACHABLE ×2');
    expect(issues[0]?.detail).toContain('CAPTURE_BACKPRESSURE ×1');
    // Source log moved aside and removed; nothing re-projects next time.
    expect(materializeGapMarkers(dir, db, needsAttention, activityLog)).toBe(0);
    expect(activityLog.recent(1)[0]?.kind).toBe('GAP_MARKERS_PROJECTED');
    expect(
      db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM app_gap_marker_projection_receipts',
      )?.n,
    ).toBe(0);
  });

  it('projects a corrupt-marker gap instead of silently deleting a truncated line', () => {
    writeMarkers([
      JSON.stringify({ markerId: 'marker-valid-1', atMs: 1, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }),
      '{"atMs":2,"eventKind":"USER_PROM', // interrupted write
      JSON.stringify({ markerId: 'marker-valid-3', atMs: 3, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }),
    ]);

    expect(materializeGapMarkers(dir, db, needsAttention, activityLog)).toBe(3);
    const detail = needsAttention.pageOpen({ limit: 50 }).issues[0]?.detail;
    expect(detail).toContain('CORE_UNREACHABLE ×2');
    expect(detail).toContain('GAP_MARKER_CORRUPT ×1');
  });

  it('treats a marker without the current identity contract as corrupt', () => {
    writeMarkers([
      JSON.stringify({ errorCode: 'CORE_UNREACHABLE' }),
    ]);

    expect(materializeGapMarkers(dir, db, needsAttention, activityLog)).toBe(1);
    expect(needsAttention.pageOpen({ limit: 50 }).issues[0]?.detail).toContain('GAP_MARKER_CORRUPT ×1');
  });

  it('does nothing when no diagnostics file exists', () => {
    expect(materializeGapMarkers(dir, db, needsAttention, activityLog)).toBe(0);
    expect(needsAttention.pageOpen({ limit: 50 }).issues).toEqual([]);
  });

  it('reopens the issue with fresh detail on a second outage', () => {
    writeMarkers([
      JSON.stringify({ markerId: 'marker-outage-1', atMs: 1, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }),
    ]);
    materializeGapMarkers(dir, db, needsAttention, activityLog);
    const first = needsAttention.pageOpen({ limit: 50 }).issues[0];
    needsAttention.dismiss(first?.issueId as string);

    writeMarkers([
      JSON.stringify({ markerId: 'marker-outage-2', atMs: 2, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CAPTURE_BACKPRESSURE' }),
    ]);
    materializeGapMarkers(dir, db, needsAttention, activityLog);

    const reopened = needsAttention.pageOpen({ limit: 50 }).issues;
    expect(reopened).toHaveLength(1);
    expect(reopened[0]?.detail).toContain('CAPTURE_BACKPRESSURE');
  });

  it('recovers files left after a crash in the projecting phase', () => {
    writeFileSync(
      join(dir, 'platform-diagnostics.jsonl.projecting-crash'),
      `${JSON.stringify({
        markerId: 'marker-crash-1',
        atMs: 1,
        eventKind: 'USER_PROMPT_SUBMITTED',
        errorCode: 'CORE_UNREACHABLE',
      })}\n`,
    );

    expect(materializeGapMarkers(dir, db, needsAttention, activityLog)).toBe(1);
    expect(needsAttention.pageOpen({ limit: 50 }).issues[0]?.detail).toContain('CORE_UNREACHABLE ×1');
  });

  it('deduplicates a claim replayed after database commit but before file removal', () => {
    const marker = JSON.stringify({
      markerId: 'marker-replayed-1',
      atMs: 1,
      eventKind: 'USER_PROMPT_SUBMITTED',
      errorCode: 'CORE_UNREACHABLE',
    });
    db.run(
      `INSERT INTO app_gap_marker_projection_receipts (marker_id, projected_at_ms)
       VALUES ('marker-replayed-1', 1)`,
    );
    writeFileSync(join(dir, 'platform-diagnostics.jsonl.projecting-replay'), `${marker}\n`);
    expect(materializeGapMarkers(dir, db, needsAttention, activityLog)).toBe(0);
    expect(activityLog.recent(10)).toHaveLength(0);
    // Once the retained claim is removed, its crash-dedup receipt is no
    // longer operationally needed and must not become permanent history.
    expect(
      db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM app_gap_marker_projection_receipts',
      )?.n,
    ).toBe(0);
  });

  it('projects lock-contention spill files together with the base log', () => {
    writeFileSync(
      join(dir, 'platform-diagnostics.jsonl.pending-bridge-1'),
      `${JSON.stringify({ markerId: 'pending-1', errorCode: 'CORE_UNREACHABLE' })}\n`,
    );
    writeMarkers([
      JSON.stringify({ markerId: 'base-1', errorCode: 'CAPTURE_BACKPRESSURE' }),
    ]);

    expect(materializeGapMarkers(dir, db, needsAttention, activityLog)).toBe(2);
    expect(needsAttention.pageOpen({ limit: 50 }).issues[0]?.detail).toContain('CORE_UNREACHABLE ×1');
    expect(needsAttention.pageOpen({ limit: 50 }).issues[0]?.detail).toContain('CAPTURE_BACKPRESSURE ×1');
  });

  it('projects an explicit failure fact when an existing marker claim is unreadable', () => {
    mkdirSync(join(dir, 'platform-diagnostics.jsonl.projecting-unreadable'));

    expect(materializeGapMarkers(dir, db, needsAttention, activityLog)).toBe(1);
    expect(needsAttention.pageOpen({ limit: 50 }).issues[0]?.detail).toContain('GAP_MARKER_UNREADABLE ×1');
    expect(activityLog.recent(1)[0]?.summary).toContain('GAP_MARKER_UNREADABLE ×1');
  });
});
