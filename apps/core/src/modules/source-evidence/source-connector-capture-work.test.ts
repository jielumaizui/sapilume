import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { BoundedRetryPolicy } from '../../support/durable-work/bounded-retry-policy.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { UserControl } from '../user-control/user-control.js';
import { CODEX_AGENT_TYPE } from '../user-control/agent-catalog.js';
import { SourceEvidence } from './source-evidence.js';
import { SourceConnectorCaptureWork, SourceConnectorWorkInvariantViolation, type SourceConnectorTerminalFailure } from './source-connector-capture-work.js';

describe('SourceConnectorCaptureWork (SourceEvidence CAPTURE owner)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let sourceEvidence: SourceEvidence;
  let agentRegistrationId: string;
  let userId: string;
  const directories: string[] = [];
  const databases: SqliteDatabase[] = [];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sapilume-source-capture-work-'));
    directories.push(directory);
    database = openDatabase(join(directory, 'test.db'), 5_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    const userControl = new UserControl(new SqliteUserControlRepository(database));
    userId = userControl.getState().userId;
    agentRegistrationId = userControl.registerAgent(CODEX_AGENT_TYPE, 'enabled').agentRegistrationId;
    sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(database, new ReadModelStore(database)),
      new DataLifecycle(new SqliteDataLifecycleRepository(database, new ReadModelStore(database))),
    );
  });

  afterEach(() => {
    runAllCleanups('Source connector capture fixture cleanup failed', [
      ...databases
        .splice(0)
        .reverse()
        .map((ownedDatabase) => () => ownedDatabase.close()),
      ...directories
        .splice(0)
        .reverse()
        .map((ownedDirectory) => () => rmSync(ownedDirectory, { recursive: true, force: true })),
    ]);
  });

  function accept(label: string) {
    const payload = `payload-${label}`;
    const accepted = sourceEvidence.connectorCapture.accept(
      {
        userId: userId,
        agentRegistrationId,
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: `native-turn-${label}`,
        eventKind: 'USER_PROMPT_SUBMITTED',
        origin: 'LIVE',
        bridgeRequestId: `bridge-${label}`,
        agentSessionGeneration: 1,
        permissionGeneration: 2,
        deletionGenerationObserved: 0,
        stopCycle: null,
        stopHookActive: null,
        payloadSha256: `sha256:${createHash('sha256').update(payload).digest('hex')}`,
        payload,
        cwdHint: null,
        occurredAtMs: null,
        capturedAtMs: 1,
      },
      { maxPendingEvents: 100, maxPendingPayloadBytes: 100_000 },
    );
    if (accepted.inboxId === null) throw new Error('accepted work has no inbox id');
    return { inboxId: accepted.inboxId, payload };
  }

  function participant(
    drain: (input: { inboxId: string; claimToken: string }) => 'committed' | 'discarded' | 'failed-corrupt',
    onTerminalFailure: (failure: SourceConnectorTerminalFailure) => void = () => undefined,
    onTerminalPurge: () => void = () => undefined,
    terminalReceiptRetentionMs = 24 * 60 * 60 * 1_000,
  ): SourceConnectorCaptureWork {
    return new SourceConnectorCaptureWork({
      capture: sourceEvidence.connectorCapture,
      drain,
      retryPolicy: new BoundedRetryPolicy({ maxAttempts: 2, baseDelayMs: 10, jitterRatio: 0 }),
      claimLeaseMs: 30_000,
      terminalReceiptRetentionMs,
      onTerminalFailure,
      onTerminalPurge,
    });
  }

  it('claims due work as content-free scheduler metadata', () => {
    const row = accept('one');
    const work = participant(() => 'committed');

    const claims = work.claimDue(Date.now(), 10);

    expect(claims).toHaveLength(1);
    expect(Object.keys(claims[0] as object).sort()).toEqual(['claimToken', 'deadlineMs', 'leaseUntilMs', 'ownerId', 'workId'].sort());
    expect(claims[0]).toMatchObject({ ownerId: 'source-connector-capture', workId: row.inboxId });
    expect(sourceEvidence.connectorCapture.inbox(row.inboxId)?.status).toBe('running');
  });

  it('requires the drain to finish the held owner transition', async () => {
    const row = accept('two');
    let observedStatus: string | null = null;
    const work = participant(({ inboxId, claimToken }) => {
      observedStatus = sourceEvidence.connectorCapture.inbox(inboxId)?.status ?? null;
      sourceEvidence.connectorCapture.discard(inboxId, claimToken, 'DELETED_GENERATION');
      return 'discarded';
    });
    const [claim] = work.claimDue(Date.now(), 10);

    await work.executeClaim(claim as OwnerWorkClaim, new AbortController().signal);

    expect(observedStatus).toBe('running');
    expect(sourceEvidence.connectorCapture.inbox(row.inboxId)).toMatchObject({
      status: 'discarded',
      payload: null,
    });
  });

  it('rejects a drain that returns while the SourceEvidence claim is still running', async () => {
    accept('three');
    const work = participant(() => 'committed');
    const [claim] = work.claimDue(Date.now(), 10);

    await expect(work.executeClaim(claim as OwnerWorkClaim, new AbortController().signal)).rejects.toBeInstanceOf(SourceConnectorWorkInvariantViolation);
  });

  it('retries once, then terminally fails and clears the only durable payload', async () => {
    const row = accept('four');
    const terminal: SourceConnectorTerminalFailure[] = [];
    const work = participant(
      () => {
        throw new Error('simulated persistent drain failure');
      },
      (failure) => terminal.push(failure),
    );
    const signal = new AbortController().signal;

    const [first] = work.claimDue(Date.now(), 10);
    await expect(work.executeClaim(first as OwnerWorkClaim, signal)).rejects.toThrow();
    work.failClaim(first as OwnerWorkClaim, { errorCode: 'Error' });
    expect(sourceEvidence.connectorCapture.inbox(row.inboxId)).toMatchObject({
      status: 'retry_wait',
      retryCount: 1,
      payload: row.payload,
    });

    const [second] = work.claimDue(Date.now() + 20, 10);
    await expect(work.executeClaim(second as OwnerWorkClaim, signal)).rejects.toThrow();
    work.failClaim(second as OwnerWorkClaim, { errorCode: 'Error' });
    expect(sourceEvidence.connectorCapture.inbox(row.inboxId)).toMatchObject({
      status: 'failed',
      retryCount: 2,
      payload: null,
      lastErrorCode: 'Error',
    });
    expect(terminal).toEqual([
      {
        inboxId: row.inboxId,
        eventKind: 'USER_PROMPT_SUBMITTED',
        errorCode: 'Error',
        attempts: 2,
      },
    ]);
  });

  it('does not let a stale failure overwrite a terminal owner transition', () => {
    const row = accept('five');
    const work = participant(() => 'committed');
    const [claim] = work.claimDue(Date.now(), 10);
    sourceEvidence.connectorCapture.discard(row.inboxId, (claim as OwnerWorkClaim).claimToken, 'DELETED_GENERATION');

    expect(() => work.failClaim(claim as OwnerWorkClaim, { errorCode: 'Error' })).not.toThrow();
    expect(sourceEvidence.connectorCapture.inbox(row.inboxId)).toMatchObject({
      status: 'discarded',
      lastErrorCode: 'DELETED_GENERATION',
    });
  });

  it('reports terminal receipt removal once so derived failure state can reconcile', async () => {
    const row = accept('purge');
    let purges = 0;
    const work = participant(
      ({ inboxId, claimToken }) => {
        sourceEvidence.connectorCapture.discard(inboxId, claimToken, 'DELETED_GENERATION');
        return 'discarded';
      },
      () => undefined,
      () => {
        purges += 1;
      },
      1,
    );
    const [claim] = work.claimDue(Date.now(), 10);
    await work.executeClaim(claim as OwnerWorkClaim, new AbortController().signal);

    expect(work.claimDue(Date.now() + 100, 10)).toEqual([]);
    expect(sourceEvidence.connectorCapture.inbox(row.inboxId)).toBeNull();
    expect(purges).toBe(1);

    work.claimDue(Date.now() + 200, 10);
    expect(purges).toBe(1);
  });
});
