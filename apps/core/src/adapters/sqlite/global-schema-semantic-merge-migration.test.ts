import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('migration 0020 semantic relation and multi-head merge contract', () => {
  it('preserves valid singular judgments while replacing the one-candidate interpretation owner', () => {
    const v19 = temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir).filter((entry) => entry.endsWith('.sql') && entry.slice(0, 4) <= '0019')) {
      copyFileSync(join(defaultMigrationsDir, name), join(v19, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v19)).toHaveLength(19);
    database.run(`INSERT INTO cg_triggers
      (trigger_id,kind,observed_deletion_generation,processor_version,priority,created_at_ms)
      VALUES ('trigger-1','EXPLICIT_COMMAND',0,'v19',1,1)`);
    database.run(`INSERT INTO cg_operations
      (operation_id,trigger_id,state,input_digest,created_at_ms,updated_at_ms,terminal_at_ms)
      VALUES ('operation-1','trigger-1','completed','v19',1,1,1)`);
    database.run(`INSERT INTO cg_model_calls
      (model_call_id,operation_id,round_no,http_attempts,repair_used,latency_ms,status,created_at_ms)
      VALUES ('call-1','operation-1',1,1,0,1,'SUCCEEDED',1)`);
    for (const suffix of ['a', 'b']) {
      database.run(
        `INSERT INTO cg_cognitions (cognition_id,current_revision_id,lifecycle_state,created_at_ms)
         VALUES (?,NULL,'ACTIVE',1)`,
        `cognition-${suffix}`,
      );
      database.run(
        `INSERT INTO cg_revisions
          (cognitive_revision_id,cognition_id,revision_no,statement,cognition_type,
           applicability_json,allowed_influence_json,temporal_validity,uncertainty,
           assertion_status,created_by_operation_id,lifecycle_state,created_at_ms)
         VALUES (?,?,1,?,'WorldClaim','{}','["RETRIEVAL"]','STANDING',0.1,
                 'AUTO_DERIVED','operation-1','ACTIVE',1)`,
        `revision-${suffix}`,
        `cognition-${suffix}`,
        `claim ${suffix}`,
      );
      database.run(`UPDATE cg_cognitions SET current_revision_id=? WHERE cognition_id=?`, `revision-${suffix}`, `cognition-${suffix}`);
    }
    database.run(`INSERT INTO cg_interpretations
      (interpretation_id,operation_id,model_call_id,round_no,statement,proposed_type,
       applicability_json,allowed_influence_json,temporal_validity,uncertainty,
       assertion_status,rationale_summary,target_span_refs_json,source_revision_refs_json,
       relation_kind,relation_revision_id,relation_confidence,relation_explanation,created_at_ms)
      VALUES ('interpretation-1','operation-1','call-1',1,'claim a','WorldClaim','{}',
              '["RETRIEVAL"]','STANDING',0.1,'AUTO_DERIVED','v19','[]','[]',
              'SUPPORTS','revision-b',0.75,'valid historical judgment',1)`);
    expect(() =>
      database.run(`INSERT INTO cg_relation_candidates
      (candidate_id,interpretation_id,operation_id,to_cognition_id,to_revision_id,
       relation_type,confidence,state,created_at_ms,updated_at_ms)
      VALUES ('candidate-1','interpretation-1','operation-1','cognition-b','revision-b',
              'SUPPORTS',0.75,'PROPOSED',1,1)`),
    ).not.toThrow();

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57,
      58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    expect(
      database.get(
        `SELECT historical_relation_kind, historical_relation_revision_id,
              relation_judgments_json
       FROM cg_interpretations WHERE interpretation_id='interpretation-1'`,
      ),
    ).toEqual({
      historical_relation_kind: 'SUPPORTS',
      historical_relation_revision_id: 'revision-b',
      relation_judgments_json: '[{"revisionId":"revision-b","kind":"SUPPORTS","confidence":0.75,"explanation":"valid historical judgment"}]',
    });
    expect(database.get(`SELECT candidate_id,state FROM cg_relation_candidates WHERE candidate_id='candidate-1'`)).toEqual({
      candidate_id: 'candidate-1',
      state: 'PROPOSED',
    });

    expect(() =>
      database.run(`INSERT INTO cg_relation_candidates
      (candidate_id,interpretation_id,operation_id,to_cognition_id,to_revision_id,
       relation_type,confidence,state,created_at_ms,updated_at_ms)
      VALUES ('candidate-2','interpretation-1','operation-1','cognition-a','revision-a',
              'CONTRADICTS',0.8,'PROPOSED',2,2)`),
    ).not.toThrow();
    expect(
      database.get(
        `SELECT COUNT(*) AS count FROM cg_relation_candidates
       WHERE interpretation_id='interpretation-1'`,
      ),
    ).toEqual({ count: 2 });
    expect(() =>
      database.run(`INSERT INTO cg_relation_candidates
      (candidate_id,interpretation_id,operation_id,to_cognition_id,to_revision_id,
       relation_type,confidence,state,created_at_ms,updated_at_ms)
      VALUES ('candidate-duplicate','interpretation-1','operation-1','cognition-b','revision-b',
              'SUPPORTS',0.5,'PROPOSED',2,2)`),
    ).toThrow(/UNIQUE/u);
    expect(() =>
      database.run(
        `UPDATE cg_interpretations SET relation_judgments_json='[]'
       WHERE interpretation_id='interpretation-1'`,
      ),
    ).toThrow(/immutable/u);
    expect(() =>
      database.run(
        `UPDATE cg_interpretations SET historical_relation_explanation='changed'
       WHERE interpretation_id='interpretation-1'`,
      ),
    ).toThrow(/immutable/u);
    expect(() =>
      database.run(`INSERT INTO cg_interpretations
      (interpretation_id,operation_id,model_call_id,round_no,statement,proposed_type,
       applicability_json,allowed_influence_json,temporal_validity,uncertainty,
       assertion_status,rationale_summary,target_span_refs_json,source_revision_refs_json,
       historical_relation_kind,historical_relation_revision_id,created_at_ms)
      VALUES ('new-historical','operation-1','call-1',1,'claim','WorldClaim','{}',
              '["RETRIEVAL"]','STANDING',0.1,'AUTO_DERIVED','invalid','[]','[]',
              'SUPPORTS','revision-b',2)`),
    ).toThrow(/read-only/u);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rejects malformed and duplicate active judgment references at the database boundary', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, defaultMigrationsDir)).toHaveLength(75);
    database.run(`INSERT INTO cg_triggers
      (trigger_id,kind,observed_deletion_generation,processor_version,priority,created_at_ms)
      VALUES ('trigger-1','EXPLICIT_COMMAND',0,'v20',1,1)`);
    database.run(`INSERT INTO cg_operations
      (operation_id,trigger_id,state,input_digest,created_at_ms,updated_at_ms,terminal_at_ms)
      VALUES ('operation-1','trigger-1','completed','v20',1,1,1)`);
    database.run(`INSERT INTO cg_model_calls
      (model_call_id,operation_id,round_no,http_attempts,repair_used,latency_ms,status,created_at_ms)
      VALUES ('call-1','operation-1',1,1,0,1,'SUCCEEDED',1)`);
    const insert = (id: string, judgments: string) =>
      database.run(
        `INSERT INTO cg_interpretations
        (interpretation_id,operation_id,model_call_id,round_no,statement,proposed_type,
         applicability_json,allowed_influence_json,temporal_validity,uncertainty,
         assertion_status,rationale_summary,target_span_refs_json,source_revision_refs_json,
         relation_judgments_json,created_at_ms)
       VALUES (?,'operation-1','call-1',1,'claim','WorldClaim','{}','["RETRIEVAL"]',
               'STANDING',0.1,'AUTO_DERIVED','v20','[]','[]',?,1)`,
        id,
        judgments,
      );
    expect(() =>
      insert(
        'duplicate',
        JSON.stringify([
          { revisionId: 'revision-a', kind: 'RELATED', confidence: 0.5, explanation: null },
          { revisionId: 'revision-a', kind: 'SUPPORTS', confidence: 0.6, explanation: null },
        ]),
      ),
    ).toThrow(/invalid relation judgments/u);
    expect(() => insert('bad-confidence', JSON.stringify([{ revisionId: 'revision-a', kind: 'RELATED', confidence: 2, explanation: null }]))).toThrow(
      /invalid relation judgments/u,
    );
    expect(() => insert('missing-kind', JSON.stringify([{ revisionId: 'revision-a', confidence: 0.5, explanation: null, unexpected: true }]))).toThrow(
      /invalid relation judgments/u,
    );
    expect(database.get('SELECT COUNT(*) AS count FROM cg_interpretations')).toEqual({ count: 0 });
  });
});
