import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  copyFileSync,
  createGlobalSchemaTestHarness,
  defaultMigrationsDir,
  join,
  ReadModelStore,
  runMigrations,
  SqliteCognitionRepository,
} from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

function version21Repository() {
  const migrations = temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((entry) => entry.endsWith('.sql') && entry.slice(0, 4) <= '0021')) {
    copyFileSync(join(defaultMigrationsDir, name), join(migrations, name));
  }
  const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, migrations)).toHaveLength(21);
  const repository = new SqliteCognitionRepository(database, new ReadModelStore(database));
  repository.insertTrigger({
    triggerId: 'trigger-1',
    kind: 'EXPLICIT_COMMAND',
    sourceRevisionId: null,
    observedDeletionGeneration: 0,
    processorVersion: 'receipt-binding-v1',
    priority: 1,
    createdAtMs: 1,
    requestIdFingerprint: null,
    subjectKey: null,
  });
  for (const operationId of ['operation-1', 'operation-2']) {
    database.run(
      `INSERT INTO cg_operations (
         operation_id, trigger_id, operation_kind, state, input_digest,
         interpretation_rounds, retry_count, claim_token, claimed_at_ms, lease_until_ms,
         created_at_ms, updated_at_ms
       ) VALUES (?, 'trigger-1', 'INTERPRETATION', 'applying', ?, 1, 0, ?, 1, 10, 1, 1)`,
      operationId,
      operationId,
      `claim-${operationId}`,
    );
  }
  return { database, repository };
}

function insertVersion21ModelCall(database: ReturnType<typeof databaseAt>, modelCallId: string, operationId: string): void {
  database.run(
    `INSERT INTO cg_model_calls (
       model_call_id, operation_id, round_no, http_attempts, repair_used,
       latency_ms, status, call_kind, created_at_ms
     ) VALUES (?, ?, 1, 1, 0, 1, 'SUCCEEDED', 'INTERPRETATION', 1)`,
    modelCallId,
    operationId,
  );
}

const modelCall = (modelCallId: string, operationId: string) => ({
  modelCallId,
  operationId,
  roundNo: 1,
  httpAttempts: 1,
  repairUsed: 0,
  latencyMs: 1,
  status: 'SUCCEEDED' as const,
  errorCode: null,
  callKind: 'INTERPRETATION' as const,
  modelProfileFingerprint: null,
  inputTokenCount: null,
  outputTokenCount: null,
  costMicrounits: null,
  windowContentResult: null,
  windowBoundaryReview: null,
  consolidationJudgment: null,
  createdAtMs: 1,
});

describe('migration 0022 Cognition model receipt binding', () => {
  it('binds every new model receipt and interpretation to one exact operation round', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    const repository = new SqliteCognitionRepository(database, new ReadModelStore(database));
    repository.insertTrigger({
      triggerId: 'trigger-1',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: null,
      observedDeletionGeneration: 0,
      processorVersion: 'receipt-binding-v1',
      priority: 1,
      createdAtMs: 1,
      requestIdFingerprint: null,
      subjectKey: null,
    });
    const operation = (operationId: string, operationKind: 'INTERPRETATION' | 'CONSOLIDATION') =>
      repository.insertOperation({
        operationId,
        operationKind,
        triggerId: 'trigger-1',
        state: 'applying',
        inputDigest: operationId,
        permissionSnapshot: null,
        interpretationRounds: 1,
        retryCount: 0,
        nextRunAtMs: null,
        waitingDeadlineMs: null,
        lastErrorCode: null,
        claimToken: 'claim-1',
        claimedAtMs: 1,
        leaseUntilMs: 10,
        resultRevisionId: null,
        failureCode: null,
        createdAtMs: 1,
        updatedAtMs: 1,
        terminalAtMs: null,
      });
    operation('operation-1', 'INTERPRETATION');
    operation('operation-2', 'CONSOLIDATION');
    const call = (
      modelCallId: string,
      operationId: string,
      roundNo: number,
      status: 'SUCCEEDED' | 'TRANSIENT_FAILURE' = 'SUCCEEDED',
      callKind: 'INTERPRETATION' | 'CONSOLIDATION' = 'INTERPRETATION',
    ) =>
      repository.insertModelCall({
        ...modelCall(modelCallId, operationId),
        roundNo,
        status,
        callKind,
        errorCode: status === 'SUCCEEDED' ? null : 'MODEL_REQUEST_TIMEOUT',
        createdAtMs: roundNo,
      });
    call('call-1', 'operation-1', 1);
    expect(() => call('call-replay', 'operation-1', 1)).toThrow();
    expect(() => call('call-foreign-kind', 'operation-2', 1, 'SUCCEEDED', 'INTERPRETATION')).toThrow();
    call('call-failed', 'operation-1', 2, 'TRANSIENT_FAILURE');
    const interpretation = (input: { interpretationId: string; operationId: string; modelCallId: string; roundNo: number }) =>
      repository.insertInterpretation({
        ...input,
        statement: 'exact receipt binding',
        proposedType: 'WorldClaim',
        applicability: {
          summary: 'receipt binding',
          activities: [],
          objects: [],
          toolsTechnologies: [],
          environments: [],
          audiences: [],
        },
        proposedAllowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 0.1,
        assertionStatus: 'AUTO_DERIVED',
        rationaleSummary: 'binding',
        targetSpanIds: ['span-1'],
        sourceRevisionIds: [],
        relationJudgments: [],
        createdAtMs: 2,
      });
    expect(() =>
      interpretation({
        interpretationId: 'foreign-operation',
        operationId: 'operation-2',
        modelCallId: 'call-1',
        roundNo: 1,
      }),
    ).toThrow();
    expect(() =>
      interpretation({
        interpretationId: 'foreign-round',
        operationId: 'operation-1',
        modelCallId: 'call-1',
        roundNo: 2,
      }),
    ).toThrow();
    expect(() =>
      interpretation({
        interpretationId: 'failed-call',
        operationId: 'operation-1',
        modelCallId: 'call-failed',
        roundNo: 2,
      }),
    ).toThrow();
    interpretation({
      interpretationId: 'bound',
      operationId: 'operation-1',
      modelCallId: 'call-1',
      roundNo: 1,
    });
    call('call-2', 'operation-1', 3);
    interpretation({
      interpretationId: 'bound-latest',
      operationId: 'operation-1',
      modelCallId: 'call-2',
      roundNo: 3,
    });
    expect(repository.successfulModelOutput('operation-1')).toMatchObject({
      modelCallId: 'call-2',
      interpretations: [{ interpretationId: 'bound-latest', modelCallId: 'call-2' }],
    });
  });

  it('fails closed instead of legitimizing replayed operation rounds', () => {
    const { database } = version21Repository();
    insertVersion21ModelCall(database, 'call-1', 'operation-1');
    insertVersion21ModelCall(database, 'call-replay', 'operation-1');

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 21 });
    expect(
      database.get(
        `SELECT name FROM sqlite_schema
       WHERE type='index' AND name='cg_model_calls_operation_round'`,
      ),
    ).toBeUndefined();
  });

  it('fails closed on a foreign interpretation receipt before publishing version 22', () => {
    const { database } = version21Repository();
    insertVersion21ModelCall(database, 'call-1', 'operation-1');
    database.run(
      `INSERT INTO cg_interpretations (
         interpretation_id, operation_id, model_call_id, round_no, statement,
         proposed_type, applicability_json, allowed_influence_json, temporal_validity,
         uncertainty, assertion_status, rationale_summary, target_span_refs_json,
         source_revision_refs_json, relation_judgments_json, created_at_ms
       ) VALUES (
         'foreign', 'operation-2', 'call-1', 1, 'foreign receipt',
         'WorldClaim', ?, '["RETRIEVAL"]', 'STANDING', 0.1,
         'AUTO_DERIVED', 'foreign', '["span-1"]', '[]', '[]', 1
       )`,
      JSON.stringify({
        summary: 'foreign receipt',
        activities: [],
        objects: [],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
      }),
    );

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 21 });
  });
});
