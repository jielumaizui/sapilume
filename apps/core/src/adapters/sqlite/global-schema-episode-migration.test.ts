import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { copyFileSync, createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteCognitionRepository } from './cognition-repository.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

function state(database: ReturnType<typeof databaseAt>, subjectKey: string): void {
  database.run(
    `INSERT INTO cg_distillation_states (
       subject_key, subject_kind, contiguous_covered_through_seq,
       partial_covered_through_ordinal, processor_version, created_at_ms, updated_at_ms
     ) VALUES (?, 'CONVERSATION_STREAM', 0, 0, 'p2-test', 1, 1)`,
    subjectKey,
  );
}

describe('migration 0018 conversation episode contract', () => {
  it('preserves exact F1 coverage bytes while replacing the permissive active table', () => {
    const v17 = temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir).filter((entry) => entry.endsWith('.sql') && entry.slice(0, 4) <= '0017')) {
      copyFileSync(join(defaultMigrationsDir, name), join(v17, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v17)).toHaveLength(17);
    state(database, 'legacy-subject');
    database.run(
      `UPDATE cg_distillation_states
       SET contiguous_covered_through_seq = 4, partial_covered_through_ordinal = 2
       WHERE subject_key = 'legacy-subject'`,
    );
    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, target_span_refs_json, context_span_refs_json,
         observed_deletion_generation, processor_version, priority, subject_key,
         window_plan_json, created_at_ms
       ) VALUES (
         'legacy-plan', 'AUTOMATIC_WINDOW', '[]', '[]', 0, 'f1', 1,
         'legacy-subject',
         '{"coveredThroughSeq":0,"partialThroughOrdinal":1,"lastTurnSourceId":null,"startSeq":1,"endSeq":1}',
         1
       )`,
    );
    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, target_span_refs_json, context_span_refs_json,
         observed_deletion_generation, processor_version, priority, subject_key,
         window_plan_json, created_at_ms
       ) VALUES (
         'legacy-terminal-plan', 'AUTOMATIC_WINDOW', '[]', '[]', 0, 'f1', 1,
         'legacy-subject',
         '{"coveredThroughSeq":1,"partialThroughOrdinal":0,"lastTurnSourceId":null,"startSeq":1,"endSeq":1}',
         1
       )`,
    );
    database.run(
      `INSERT INTO cg_operations
         (operation_id, trigger_id, state, input_digest, priority, retry_count,
          due_at_ms, last_error_code, created_at_ms, updated_at_ms, terminal_at_ms)
       VALUES
         ('legacy-running-operation', 'legacy-plan', 'applying', 'running', 1, 2,
          NULL, NULL, 1, 2, NULL),
         ('legacy-terminal-operation', 'legacy-terminal-plan', 'completed', 'terminal', 1, 0,
          NULL, NULL, 1, 2, 2)`,
    );
    database.run(
      `INSERT INTO cg_coverage_segments (
         segment_id, subject_key, channel, kind, start_seq, end_seq,
         source_revision_refs_json, evidence_span_refs_json,
         window_status, window_result_json, created_at_ms
       ) VALUES (
         'legacy-covered-current', 'legacy-subject', 'AUTOMATIC', 'COVERED', 3, 4,
         '[]', '[]', 'COVERED_NO_ADMISSIBLE', '{"noChangeCount":1}', 11
       )`,
    );
    database.run(
      `INSERT INTO cg_coverage_segments (
         segment_id, subject_key, channel, kind, start_seq, end_seq,
         source_revision_refs_json, evidence_span_refs_json,
         window_status, window_result_json, created_at_ms
       ) VALUES (
         'legacy-covered', 'legacy-subject', 'AUTOMATIC', 'COVERED', 1, 2,
         '[]', '[]', 'COVERED_NO_ADMISSIBLE', '{"noChangeCount":0}', 10
       )`,
    );
    database.run(
      `INSERT INTO cg_coverage_segments (
         segment_id, subject_key, channel, kind, start_seq, end_seq,
         source_revision_refs_json, evidence_span_refs_json,
         window_status, window_result_json, created_at_ms
       ) VALUES (
         'legacy-tail', 'legacy-subject', 'AUTOMATIC', 'OPEN_TAIL', 5, 5,
         '[]', '[]', 'OPEN_TAIL', NULL, 12
       )`,
    );
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55,
      56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(
      database.all(
        `SELECT segment_id, contract_version, window_status, historical_window_status,
              historical_window_result_json, revisit_trigger
       FROM cg_coverage_segments ORDER BY segment_id`,
      ),
    ).toEqual([
      {
        segment_id: 'legacy-covered',
        contract_version: 'F1_LEGACY',
        window_status: 'COVERED',
        historical_window_status: 'COVERED_NO_ADMISSIBLE',
        historical_window_result_json: '{"noChangeCount":0}',
        revisit_trigger: null,
      },
      {
        segment_id: 'legacy-covered-current',
        contract_version: 'F1_LEGACY',
        window_status: 'COVERED',
        historical_window_status: 'COVERED_NO_ADMISSIBLE',
        historical_window_result_json: '{"noChangeCount":1}',
        revisit_trigger: null,
      },
      {
        segment_id: 'legacy-tail',
        contract_version: 'F1_LEGACY',
        window_status: 'WAITING_FOR_CONTEXT',
        historical_window_status: 'OPEN_TAIL',
        historical_window_result_json: null,
        revisit_trigger: 'NEXT_COMPLETE_TURN',
      },
    ]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(
      database.get(
        `SELECT state, retry_count AS retryCount, due_at_ms AS dueAt,
              last_error_code AS errorCode, claim_token AS claimToken
       FROM cg_operations WHERE operation_id = 'legacy-running-operation'`,
      ),
    ).toEqual({
      state: 'received',
      retryCount: 0,
      dueAt: 0,
      errorCode: 'P2_WINDOW_CONTRACT_REPLAN',
      claimToken: null,
    });
    expect(
      database.get(
        `SELECT target_span_refs_json AS targetRefs, context_span_refs_json AS contextRefs,
              window_plan_json AS windowPlan
       FROM cg_triggers WHERE trigger_id = 'legacy-plan'`,
      ),
    ).toEqual({ targetRefs: '[]', contextRefs: '[]', windowPlan: null });
    expect(
      database.get(
        `SELECT json_type(window_plan_json, '$.episodeId') AS episodeType,
              json_extract(window_plan_json, '$.boundaryCloseAllowed') AS closeAllowed,
              json_extract(window_plan_json, '$.failureScanThroughSeq') AS failureScan,
              json_array_length(json_extract(window_plan_json, '$.failureSourceRevisionRefs')) AS failureRefs
       FROM cg_triggers WHERE trigger_id = 'legacy-terminal-plan'`,
      ),
    ).toEqual({ episodeType: 'null', closeAllowed: 0, failureScan: 1, failureRefs: 0 });
    expect(
      database.get(
        `SELECT state, terminal_at_ms AS terminalAt
       FROM cg_operations WHERE operation_id = 'legacy-terminal-operation'`,
      ),
    ).toEqual({ state: 'completed', terminalAt: 2 });
    expect(
      database.all(
        `SELECT segment_id, scan_through_seq, partial_through_ordinal
       FROM cg_coverage_segments WHERE kind = 'COVERED' ORDER BY start_seq`,
      ),
    ).toEqual([
      { segment_id: 'legacy-covered', scan_through_seq: 2, partial_through_ordinal: 0 },
      { segment_id: 'legacy-covered-current', scan_through_seq: 4, partial_through_ordinal: 2 },
    ]);
  });

  it('derives scan progress from immutable windows without advancing contiguous coverage over a hole', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    state(database, 'subject');
    state(database, 'other-subject');
    const repository = new SqliteCognitionRepository(database, new ReadModelStore(database));
    const episode = repository.createConversationEpisode({
      episodeId: 'episode-1',
      subjectKey: 'subject',
      startSeq: 1,
      processorVersion: 'p2-test',
      createdAtMs: 1,
    });
    const segment = (input: {
      id: string;
      kind: 'COVERED' | 'HOLE';
      start: number;
      end: number;
      at: number;
      scan?: number;
      partial?: number;
      subjectKey?: string;
    }) =>
      repository.insertCoverageSegment({
        segmentId: input.id,
        subjectKey: input.subjectKey ?? 'subject',
        episodeId: episode.episodeId,
        contractVersion: 'P2_EPISODE_V1',
        channel: 'AUTOMATIC',
        kind: input.kind,
        startSeq: input.start,
        endSeq: input.end,
        scanThroughSeq: input.scan ?? input.end,
        partialThroughOrdinal: input.partial ?? 0,
        sourceRevisionRefs: [],
        evidenceSpanRefs: [],
        overlapRevisionRefs: null,
        windowStatus: input.kind === 'COVERED' ? 'COVERED' : 'FAILED',
        windowResult: input.kind === 'COVERED' ? { kind: 'COVERED_NO_CANDIDATE', reasonCode: 'TEST' } : null,
        boundaryReview:
          input.kind === 'COVERED'
            ? {
                decision: 'KEEP_OPEN',
                reasonCode: 'TEST',
                openClaimSpanIds: [],
                revisitTrigger: null,
              }
            : null,
        revisitTrigger: null,
        gapCode: input.kind === 'HOLE' ? 'TEST_GAP' : null,
        operationId: null,
        createdAtMs: input.at,
      });
    segment({ id: 'hole', kind: 'HOLE', start: 1, end: 1, at: 2 });
    segment({ id: 'later', kind: 'COVERED', start: 2, end: 3, at: 3 });
    expect(repository.coverageScanProgress('subject')).toEqual({
      scanThroughSeq: 3,
      partialThroughOrdinal: 0,
    });
    expect(repository.contiguousCoveredThroughSeq('subject', 3)).toBe(0);
    segment({ id: 'recovered', kind: 'COVERED', start: 1, end: 1, at: 4 });
    expect(repository.contiguousCoveredThroughSeq('subject', 3)).toBe(3);
    segment({ id: 'partial', kind: 'COVERED', start: 4, end: 4, scan: 3, partial: 2, at: 5 });
    expect(repository.coverageScanProgress('subject')).toEqual({
      scanThroughSeq: 3,
      partialThroughOrdinal: 2,
    });
    segment({ id: 'partial-complete', kind: 'COVERED', start: 4, end: 4, at: 6 });
    expect(repository.coverageScanProgress('subject')).toEqual({
      scanThroughSeq: 4,
      partialThroughOrdinal: 0,
    });
    expect(() =>
      segment({
        id: 'wrong-subject',
        kind: 'COVERED',
        start: 1,
        end: 1,
        at: 7,
        subjectKey: 'other-subject',
      }),
    ).toThrow();
    expect(() =>
      repository.createConversationEpisode({
        episodeId: 'episode-2',
        subjectKey: 'subject',
        startSeq: 4,
        processorVersion: 'p2-test',
        createdAtMs: 8,
      }),
    ).toThrow();
  });
});
