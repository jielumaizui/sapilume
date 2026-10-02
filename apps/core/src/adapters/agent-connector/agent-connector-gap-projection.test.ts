import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../sqlite/database.js';
import { runMigrations } from '../sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { ActivityLog } from '../../support/activity-log.js';
import { NeedsAttention } from '../../support/needs-attention.js';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { materializeAgentConnectorGapMarkers } from './agent-connector-gap-projection.js';

describe('materializeAgentConnectorGapMarkers', () => {
  let dir: string;
  let db: SqliteDatabase;
  let needsAttention: NeedsAttention;
  let activityLog: ActivityLog;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-agent-gap-projection-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    needsAttention = new NeedsAttention(db);
    activityLog = new ActivityLog(db);
  });

  afterEach(() => {
    productionResourceCleanupPolicy.run('gap projection fixture cleanup failed', [() => db.close(), () => rmSync(dir, { recursive: true, force: true })]);
  });

  function marker(agentType: string, errorCode: string): string {
    return JSON.stringify({
      markerId: randomUUID(),
      atMs: 1,
      agentType,
      source: 'test-bridge',
      eventKind: 'USER_PROMPT_SUBMITTED',
      errorCode,
      contractVersion: 16,
    });
  }

  function writeMarkers(lines: string[]): void {
    writeFileSync(join(dir, 'platform-diagnostics.jsonl'), `${lines.join('\n')}\n`);
  }

  it('opens agent-scoped issues and keeps base-stream receipts until rotation', () => {
    writeMarkers([marker('codex', 'CORE_UNREACHABLE'), marker('codex', 'CORE_UNREACHABLE'), marker('claude-code', 'CAPTURE_BACKPRESSURE')]);

    expect(materializeAgentConnectorGapMarkers(dir, db, needsAttention, activityLog)).toBe(3);
    const issues = needsAttention.pageOpen({ limit: 50 }).issues;
    expect(issues).toHaveLength(2);
    expect(issues.find(({ objectKey }) => objectKey === 'codex')?.detail).toContain('CORE_UNREACHABLE ×2');
    expect(issues.find(({ objectKey }) => objectKey === 'claude-code')?.detail).toContain('CAPTURE_BACKPRESSURE ×1');
    expect(materializeAgentConnectorGapMarkers(dir, db, needsAttention, activityLog)).toBe(0);
    expect(activityLog.recent(2)).toHaveLength(2);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_gap_marker_projection_receipts')?.n).toBe(3);
  });

  it('materializes a corrupt marker instead of silently deleting it', () => {
    writeMarkers([marker('codex', 'CORE_UNREACHABLE'), '{"agentType":"codex"']);

    expect(materializeAgentConnectorGapMarkers(dir, db, needsAttention, activityLog)).toBe(2);
    const issues = needsAttention.pageOpen({ limit: 50 }).issues;
    expect(issues.find(({ objectKey }) => objectKey === 'codex')?.detail).toContain('CORE_UNREACHABLE ×1');
    expect(issues.find(({ objectKey }) => objectKey === 'agent-connector')?.detail).toContain('GAP_MARKER_CORRUPT ×1');
  });

  it('does nothing when no diagnostics file exists', () => {
    expect(materializeAgentConnectorGapMarkers(dir, db, needsAttention, activityLog)).toBe(0);
    expect(needsAttention.pageOpen({ limit: 50 }).issues).toEqual([]);
  });

  it('reopens the same Agent issue with the next outage detail', () => {
    writeMarkers([marker('codex', 'CORE_UNREACHABLE')]);
    materializeAgentConnectorGapMarkers(dir, db, needsAttention, activityLog);
    needsAttention.dismiss(needsAttention.pageOpen({ limit: 50 }).issues[0]?.issueId as string);

    writeMarkers([marker('codex', 'CAPTURE_BACKPRESSURE')]);
    materializeAgentConnectorGapMarkers(dir, db, needsAttention, activityLog);

    expect(needsAttention.pageOpen({ limit: 50 }).issues[0]?.detail).toContain('CAPTURE_BACKPRESSURE');
  });

  it('deduplicates the retained base stream after database commit', () => {
    const raw = marker('codex', 'CORE_UNREACHABLE');
    writeFileSync(join(dir, 'platform-diagnostics.jsonl'), `${raw}\n`);

    expect(materializeAgentConnectorGapMarkers(dir, db, needsAttention, activityLog)).toBe(1);
    expect(materializeAgentConnectorGapMarkers(dir, db, needsAttention, activityLog)).toBe(0);
    expect(activityLog.recent(10)).toHaveLength(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_gap_marker_projection_receipts')?.n).toBe(1);
  });

  it('projects a fixed spill slot and an unreadable slot without hiding either failure', () => {
    writeMarkers([marker('claude-code', 'CAPTURE_BACKPRESSURE')]);
    writeFileSync(join(dir, 'platform-diagnostics.jsonl.pending-00'), `${marker('codex', 'CORE_UNREACHABLE')}\n`);
    mkdirSync(join(dir, 'platform-diagnostics.jsonl.pending-01'));

    expect(materializeAgentConnectorGapMarkers(dir, db, needsAttention, activityLog)).toBe(3);
    const issues = needsAttention.pageOpen({ limit: 50 }).issues;
    expect(issues.find(({ objectKey }) => objectKey === 'codex')?.detail).toContain('CORE_UNREACHABLE');
    expect(issues.find(({ objectKey }) => objectKey === 'claude-code')?.detail).toContain('CAPTURE_BACKPRESSURE');
    expect(issues.find(({ objectKey }) => objectKey === 'agent-connector')?.detail).toContain('GAP_MARKER_UNREADABLE');
  });

  it('does not read symlinked diagnostics and records their unreadable paths', () => {
    const target = join(dir, 'outside.jsonl');
    writeFileSync(target, `${marker('codex', 'CORE_UNREACHABLE')}\n`);
    symlinkSync(target, join(dir, 'platform-diagnostics.jsonl'));
    symlinkSync(target, join(dir, 'platform-diagnostics.jsonl.pending-00'));

    expect(materializeAgentConnectorGapMarkers(dir, db, needsAttention, activityLog)).toBe(2);
    expect(needsAttention.pageOpen({ limit: 50 }).issues).toHaveLength(1);
    expect(needsAttention.pageOpen({ limit: 50 }).issues[0]?.detail).toContain('GAP_MARKER_UNREADABLE ×2');
    expect(readFileSync(target, 'utf8')).toContain('CORE_UNREACHABLE');
  });
});
