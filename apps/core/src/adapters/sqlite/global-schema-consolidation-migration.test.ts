import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('migration 0019 Cognition consolidation operation', () => {
  it('backfills the active call-purpose names and enforces an immutable bounded cut', () => {
    const v18 = temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir).filter((entry) => entry.endsWith('.sql') && entry.slice(0, 4) <= '0018')) {
      copyFileSync(join(defaultMigrationsDir, name), join(v18, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v18)).toHaveLength(18);
    database.run(`INSERT INTO cg_distillation_states
      (subject_key,subject_kind,processor_version,created_at_ms,updated_at_ms)
      VALUES ('subject-1','CONVERSATION_STREAM','v18',1,1)`);
    database.run(`INSERT INTO cg_triggers
      (trigger_id,kind,target_span_refs_json,context_span_refs_json,
       observed_deletion_generation,processor_version,priority,subject_key,created_at_ms)
      VALUES ('trigger-1','AUTOMATIC_WINDOW','[]','[]',0,'v18',1,'subject-1',1)`);
    database.run(`INSERT INTO cg_operations
      (operation_id,trigger_id,state,input_digest,priority,created_at_ms,updated_at_ms,terminal_at_ms)
      VALUES ('operation-1','trigger-1','completed','legacy',1,1,1,1)`);
    database.run(`INSERT INTO cg_model_calls
      (model_call_id,operation_id,round_no,http_attempts,repair_used,latency_ms,status,created_at_ms)
      VALUES ('call-1','operation-1',1,1,0,1,'SUCCEEDED',1)`);
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56,
      57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get(`SELECT operation_kind AS operationKind FROM cg_operations WHERE operation_id='operation-1'`)).toEqual({
      operationKind: 'INTERPRETATION',
    });
    expect(
      database.get(
        `SELECT historical_model_role AS historicalRole, call_kind AS callKind,
              consolidation_judgment_json AS judgment FROM cg_model_calls`,
      ),
    ).toEqual({ historicalRole: 'INTERPRETATION', callKind: 'INTERPRETATION', judgment: null });

    database.run(`INSERT INTO cg_conversation_episodes
      (episode_id,subject_key,episode_seq,status,start_seq,end_seq,boundary_reason_code,
       open_claim_span_refs_json,processor_version,created_at_ms,updated_at_ms,closed_at_ms)
      VALUES ('episode-1','subject-1',1,'CLOSED',1,2,'COMPLETE','[]','v19',1,2,2)`);
    database.run(`INSERT INTO cg_operations
      (operation_id,operation_kind,model_purpose,trigger_id,state,input_digest,priority,created_at_ms,updated_at_ms)
      VALUES ('operation-cut','CONSOLIDATION','COGNITION_CONSOLIDATION','trigger-1','received','cut',1,2,2)`);
    const valid = `INSERT INTO cg_consolidation_cuts
      (cut_id,operation_id,episode_id,subject_key,cut_seq,cut_digest,input_revision_ids_json,
       evidence_span_refs_json,allowed_influence_json,denied_agent_ids_json,created_at_ms)
      VALUES ('cut-1','operation-cut','episode-1','subject-1',1,?,
       '["revision-1","revision-2"]',
       '[{"evidenceSpanId":"span-1","sourceRevisionId":"source-revision-1","sourceId":"source-1"}]',
       '["RETRIEVAL"]','[]',2)`;
    database.run(valid, `sha256:${'a'.repeat(64)}`);
    expect(() => database.run(`UPDATE cg_consolidation_cuts SET denied_agent_ids_json='["agent-1"]' WHERE cut_id='cut-1'`)).toThrow(/immutable/u);
    database.run(`INSERT INTO cg_operations
      (operation_id,operation_kind,model_purpose,trigger_id,state,input_digest,priority,created_at_ms,updated_at_ms)
      VALUES ('operation-2','CONSOLIDATION','COGNITION_CONSOLIDATION','trigger-1','received','invalid-2',1,2,2),
             ('operation-3','CONSOLIDATION','COGNITION_CONSOLIDATION','trigger-1','received','invalid-3',1,2,2)`);
    expect(() =>
      database.run(
        `INSERT INTO cg_consolidation_cuts
       (cut_id,operation_id,episode_id,subject_key,cut_seq,cut_digest,input_revision_ids_json,
        evidence_span_refs_json,allowed_influence_json,denied_agent_ids_json,created_at_ms)
       VALUES ('cut-2','operation-2','episode-1','subject-1',2,?,
        '["only-one"]','[]','[]','[]',2)`,
        `sha256:${'b'.repeat(64)}`,
      ),
    ).toThrow(/CHECK constraint/u);
    expect(() =>
      database.run(
        `INSERT INTO cg_consolidation_cuts
       (cut_id,operation_id,episode_id,subject_key,cut_seq,cut_digest,input_revision_ids_json,
        evidence_span_refs_json,allowed_influence_json,denied_agent_ids_json,created_at_ms)
       VALUES ('cut-3','operation-3','episode-1','subject-1',3,?,
        '["revision-1","revision-2"]',
        '[{"evidenceSpanId":"span-1","sourceRevisionId":"revision-1","sourceId":"source-1"}]',
        '["RETRIEVAL"]',?,2)`,
        `sha256:${'c'.repeat(64)}`,
        JSON.stringify(Array.from({ length: 65 }, (_, index) => `a-${index}`)),
      ),
    ).toThrow(/CHECK constraint/u);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
