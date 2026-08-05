import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { NeedsAttention } from './needs-attention.js';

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
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('preserves a dismissal until authoritative detail changes, then resolves on recovery', () => {
    needsAttention.synchronize('CONNECTOR_EVENT_FAILED', 'codex', 'one failed event');
    const issue = needsAttention.listOpen()[0];
    expect(issue).toMatchObject({
      code: 'CONNECTOR_EVENT_FAILED',
      objectKey: 'codex',
      detail: 'one failed event',
    });
    expect(needsAttention.dismiss(issue?.issueId as string)).toBe(true);

    needsAttention.synchronize('CONNECTOR_EVENT_FAILED', 'codex', 'one failed event');
    expect(needsAttention.listOpen()).toEqual([]);
    expect(
      db.get<{ state: string }>(
        "SELECT state FROM app_needs_attention WHERE code = 'CONNECTOR_EVENT_FAILED' AND object_key = 'codex'",
      ),
    ).toEqual({ state: 'dismissed' });

    needsAttention.synchronize('CONNECTOR_EVENT_FAILED', 'codex', 'two failed events');
    expect(needsAttention.listOpen()).toEqual([
      expect.objectContaining({ detail: 'two failed events' }),
    ]);

    needsAttention.synchronize('CONNECTOR_EVENT_FAILED', 'codex', null);
    expect(needsAttention.listOpen()).toEqual([]);
    expect(
      db.get<{ state: string }>(
        "SELECT state FROM app_needs_attention WHERE code = 'CONNECTOR_EVENT_FAILED' AND object_key = 'codex'",
      ),
    ).toEqual({ state: 'resolved' });
  });
});
