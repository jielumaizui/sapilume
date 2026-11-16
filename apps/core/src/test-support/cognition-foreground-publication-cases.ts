import { expect, it } from 'vitest';
import type { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { Cognition } from '../modules/cognition/cognition.js';
import { createCognitionForegroundPublisher } from '../composition/cognition-foreground-publisher-composition.js';

interface ForegroundHarness {
  readonly cognition: Cognition;
  readonly database: SqliteDatabase;
  readonly repository: SqliteCognitionRepository;
}

/** Exercise the real Cognition/SQLite owner using the caller's isolated fixture. */
export function registerCognitionForegroundPublicationCases(setup: () => ForegroundHarness): void {
  it.each(['darwin', 'win32'] as const)('commits a %s foreground burst once with isolated domain errors and exact idempotency', async (platform) => {
    const harness = setup();
    let commits = 0;
    const publisher = createCognitionForegroundPublisher(
      harness.cognition,
      {
        transaction: <T>(operation: () => T): T => {
          const value = harness.database.transaction(operation);
          commits += 1;
          return value;
        },
      },
      platform,
    );
    const request = {
      kind: 'DISTILL' as const,
      channel: 'BROWSER' as const,
      commandText: 'exact synthetic command',
      callerIdempotencyKey: 'same-turn-replay',
      agentRegistrationId: null,
      targetHint: null,
    };
    const results = await Promise.allSettled([
      publisher.admit(request),
      publisher.admit({ kind: 'DISTILL' } as never),
      publisher.admit({ ...request, commandText: 'conflicting replay' }),
      publisher.admit(request),
    ]);
    expect(commits).toBe(1);
    expect(harness.database.inTransaction).toBe(false);
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { name: 'CognitionCommandInvalid' } });
    expect(results[2]).toMatchObject({ status: 'rejected', reason: { name: 'CognitionCommandReplayConflict' } });
    expect(results[0]).toMatchObject({ status: 'fulfilled', value: { replayed: false } });
    expect(results[3]).toMatchObject({ status: 'fulfilled', value: { replayed: true } });
    if (results[0]!.status !== 'fulfilled' || results[3]!.status !== 'fulfilled') throw new Error('valid replay rejected');
    expect(results[3]!.value).toEqual({ ...results[0]!.value, replayed: true });
    expect(harness.database.get<{ count: number }>('SELECT count(*) AS count FROM cg_explicit_commands')?.count).toBe(1);
    expect(harness.repository.getOperation(results[0]!.value.operationId)?.state).toBe('received');
  });

  it.each(['darwin', 'win32'] as const)('rolls back a failed native commit and retries the complete %s admission group', async (platform) => {
    const harness = setup();
    harness.database.exec(
      `CREATE TEMP TABLE fault_parent(id INTEGER PRIMARY KEY);
        CREATE TEMP TABLE fault_child(id INTEGER REFERENCES fault_parent(id) DEFERRABLE INITIALLY DEFERRED)`,
    );
    let failCommit = true;
    const publisher = createCognitionForegroundPublisher(
      harness.cognition,
      {
        transaction: <T>(operation: () => T): T =>
          harness.database.transaction(() => {
            const result = operation();
            if (failCommit) harness.database.run('INSERT INTO fault_child VALUES (1)');
            return result;
          }),
      },
      platform,
    );
    const requests = [1, 2].map((ordinal) => ({
      kind: 'DISTILL' as const,
      channel: 'BROWSER' as const,
      commandText: 'exact synthetic command',
      callerIdempotencyKey: `commit-retry-${ordinal}`,
      agentRegistrationId: null,
      targetHint: null,
    }));
    const results = await Promise.allSettled(requests.map((request) => publisher.admit(request)));
    expect(results).toEqual(
      requests.map(() => expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }) })),
    );
    expect(harness.database.inTransaction).toBe(false);
    for (const table of ['cg_explicit_commands', 'cg_operations', 'cg_triggers', 'app_projection_work_receipts']) {
      expect(harness.database.get<{ count: number }>(`SELECT count(*) AS count FROM ${table}`)?.count, table).toBe(0);
    }
    failCommit = false;
    const retried = await Promise.all(requests.map((request) => publisher.admit(request)));
    expect(retried.map((receipt) => receipt.replayed)).toEqual([false, false]);
    const replayed = await Promise.all(requests.map((request) => publisher.admit(request)));
    expect(replayed).toEqual(retried.map((receipt) => ({ ...receipt, replayed: true })));
  });

  it.each(['darwin', 'win32'] as const)('does not acknowledge %s notification delivery before its native commit succeeds', async (platform) => {
    const harness = setup();
    const commands = [1, 2].map((ordinal) =>
      harness.cognition.submit({
        kind: 'DISTILL',
        channel: 'BROWSER',
        commandText: 'exact synthetic command',
        callerIdempotencyKey: `delivery-retry-${ordinal}`,
        agentRegistrationId: null,
        targetHint: null,
      }),
    );
    for (const command of commands)
      harness.repository.finalizeCommand(command.commandId, {
        finalResult: 'MODEL_SETUP_REQUIRED',
        finalCognitionId: null,
        finalDetailCode: null,
        finalizedAtMs: 1,
      });
    harness.database.exec(
      `CREATE TEMP TABLE fault_parent(id INTEGER PRIMARY KEY);
        CREATE TEMP TABLE fault_child(id INTEGER REFERENCES fault_parent(id) DEFERRABLE INITIALLY DEFERRED)`,
    );
    let failCommit = true;
    const publisher = createCognitionForegroundPublisher(
      harness.cognition,
      {
        transaction: <T>(operation: () => T): T =>
          harness.database.transaction(() => {
            const result = operation();
            if (failCommit) harness.database.run('INSERT INTO fault_child VALUES (1)');
            return result;
          }),
      },
      platform,
    );
    const results = await Promise.allSettled(commands.map(({ commandId }) => publisher.markNotificationDelivered(commandId)));
    expect(results).toEqual(
      commands.map(() => expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }) })),
    );
    for (const command of commands) expect(harness.cognition.commandView(command.operationId)?.notificationDelivered).toBe(false);
    failCommit = false;
    await Promise.all(commands.map(({ commandId }) => publisher.markNotificationDelivered(commandId)));
    for (const command of commands) expect(harness.cognition.commandView(command.operationId)?.notificationDelivered).toBe(true);
    const before = commands.map(({ commandId }) => harness.repository.findCommandById(commandId));
    await Promise.all(commands.map(({ commandId }) => publisher.markNotificationDelivered(commandId)));
    expect(commands.map(({ commandId }) => harness.repository.findCommandById(commandId))).toEqual(before);
  });
}
