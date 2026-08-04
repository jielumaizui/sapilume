import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { ActivityLog } from './activity-log.js';
import { NeedsAttention } from './needs-attention.js';
import { projectGapMarkers } from './gap-projection.js';

describe('projectGapMarkers', () => {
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
      JSON.stringify({ atMs: 1, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }),
      JSON.stringify({ atMs: 2, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }),
      JSON.stringify({ atMs: 3, eventKind: 'ASSISTANT_STOP_OBSERVED', errorCode: 'CAPTURE_BACKPRESSURE' }),
    ]);

    const count = projectGapMarkers(dir, needsAttention, activityLog);

    expect(count).toBe(3);
    const issues = needsAttention.listOpen();
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'CONNECTOR_GAP' });
    expect(issues[0]?.detail).toContain('CORE_UNREACHABLE ×2');
    expect(issues[0]?.detail).toContain('CAPTURE_BACKPRESSURE ×1');
    // Source log moved aside and removed; nothing re-projects next time.
    expect(projectGapMarkers(dir, needsAttention, activityLog)).toBe(0);
    expect(activityLog.recent(1)[0]?.kind).toBe('GAP_MARKERS_PROJECTED');
  });

  it('skips truncated lines and still projects the valid ones', () => {
    writeMarkers([
      JSON.stringify({ atMs: 1, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }),
      '{"atMs":2,"eventKind":"USER_PROM', // interrupted write
      JSON.stringify({ atMs: 3, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }),
    ]);

    expect(projectGapMarkers(dir, needsAttention, activityLog)).toBe(2);
    expect(needsAttention.listOpen()[0]?.detail).toContain('CORE_UNREACHABLE ×2');
  });

  it('does nothing when no diagnostics file exists', () => {
    expect(projectGapMarkers(dir, needsAttention, activityLog)).toBe(0);
    expect(needsAttention.listOpen()).toEqual([]);
  });

  it('reopens the issue with fresh detail on a second outage', () => {
    writeMarkers([
      JSON.stringify({ atMs: 1, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' }),
    ]);
    projectGapMarkers(dir, needsAttention, activityLog);
    const first = needsAttention.listOpen()[0];
    needsAttention.dismiss(first?.issueId as string);

    writeMarkers([
      JSON.stringify({ atMs: 2, eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CAPTURE_BACKPRESSURE' }),
    ]);
    projectGapMarkers(dir, needsAttention, activityLog);

    const reopened = needsAttention.listOpen();
    expect(reopened).toHaveLength(1);
    expect(reopened[0]?.detail).toContain('CAPTURE_BACKPRESSURE');
  });
});
