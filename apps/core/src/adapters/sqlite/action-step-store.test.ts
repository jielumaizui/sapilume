import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { FrozenActionExecution } from '../../modules/action/action-persistence-port.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { SqliteActionStepStore } from './action-step-store.js';
import { SqliteDatabase } from './database.js';

const databases: SqliteDatabase[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});
const claim: OwnerWorkClaim = {
  ownerId: 'action',
  workId: 'execution',
  claimToken: 'claim',
  leaseUntilMs: Date.now() + 60_000,
  deadlineMs: Date.now() + 60_000,
};
class TestStore extends SqliteActionStepStore {
  owns() {
    return true;
  }
  frozen(): FrozenActionExecution | null {
    return null;
  }
}
function fixture() {
  const database = new SqliteDatabase(new Database(':memory:'));
  databases.push(database);
  database.exec(`
    CREATE TABLE ac_executions(execution_id TEXT PRIMARY KEY, state TEXT, purpose TEXT, restore_epoch INTEGER,
      experiment_permit_id TEXT, training_permit_id TEXT, capability_revision_id TEXT, method_digest TEXT,
      output_source_id TEXT, output_source_revision_id TEXT, observation_request_ref TEXT);
    CREATE TABLE ac_execution_steps(execution_id TEXT,node_id INTEGER,attempt_no INTEGER,state TEXT,claim_token TEXT,
      effect_ref TEXT,input_digest TEXT,updated_at_ms INTEGER);
    CREATE TABLE se_capability_output_receipts(execution_id TEXT,node_id INTEGER,source_id TEXT,source_revision_id TEXT,evidence_span_id TEXT);
    CREATE TABLE sl_schema_metadata(metadata_id INTEGER,restore_epoch INTEGER);
    CREATE TABLE ev_capability_trial_results(execution_id TEXT,permit_id TEXT,evaluation_id TEXT,score_json TEXT);
    CREATE TABLE ev_evaluations(evaluation_id TEXT,state TEXT,valid_until_ms INTEGER);
    CREATE TABLE ev_training_permits(execution_id TEXT,permit_id TEXT,learning_attempt_id TEXT,capability_revision_id TEXT,permit_kind TEXT);
    CREATE TABLE ev_learning_attempts(learning_attempt_id TEXT,execution_id TEXT,state TEXT,method_ref_json TEXT,evaluation_id TEXT);
    CREATE TABLE ev_capability_bodies(revision_id TEXT,content_state TEXT,manifest_digest TEXT,role TEXT);
    CREATE TABLE ev_model_attempts(attempt_id TEXT,action_execution_id TEXT,state TEXT);
    INSERT INTO sl_schema_metadata VALUES(1,0);
    INSERT INTO ac_executions VALUES('execution','RUNNING','TRAIN',0,NULL,'training','method','digest',NULL,NULL,NULL);
    INSERT INTO ac_execution_steps VALUES('execution',9,1,'RESERVED','claim',NULL,NULL,0);
    INSERT INTO ev_model_attempts VALUES('attempt','execution','RESERVED');
    INSERT INTO ev_training_permits VALUES('execution','training','learning','method','CANDIDATE');
    INSERT INTO ev_learning_attempts VALUES('learning','parent','TRAINING',NULL,NULL);
    INSERT INTO ev_capability_bodies VALUES('method','AVAILABLE','digest','TASK_METHOD');
  `);
  return { database, store: new TestStore(database) };
}
describe('Action step canonical presentation and protected model effects', () => {
  it('presents only execution-bound outputs and observations at arbitrary graph nodes', () => {
    const { database, store } = fixture();
    database.exec(`INSERT INTO se_capability_output_receipts VALUES
      ('execution',6,'decoy','decoy-revision','decoy-span'),
      ('execution',4,'old-question','old-revision','old-span'),
      ('execution',12,'result','revision','span'),
      ('execution',9,'question','question-revision','question-span');
      UPDATE ac_executions SET output_source_id='result', output_source_revision_id='revision', observation_request_ref='question-span';`);
    expect(store.presentation('execution')).toMatchObject({
      output: { sourceId: 'result', sourceRevisionId: 'revision', evidenceSpanId: 'span' },
      observation: { sourceId: 'question', sourceRevisionId: 'question-revision', evidenceSpanId: 'question-span' },
    });
    database.exec("UPDATE ac_executions SET output_source_revision_id='foreign',observation_request_ref=NULL");
    expect(store.presentation('execution')).toMatchObject({ output: null, observation: null });
  });
  it('reserves and sends a current TASK_METHOD candidate training effect', () => {
    const { database, store } = fixture();
    store.reserveExperimentalEffect(claim, 'attempt', 'input');
    database.exec("UPDATE ev_model_attempts SET state='SENT'");
    store.sentExperimentalEffect(claim, 'attempt');
    expect(database.get('SELECT state,effect_ref FROM ac_execution_steps')).toEqual({ state: 'SENT', effect_ref: 'attempt' });
  });
  it.each([
    "UPDATE ev_learning_attempts SET state='CANCELLED'",
    "UPDATE ev_capability_bodies SET manifest_digest='other'",
    "UPDATE ac_executions SET capability_revision_id='other'",
    "UPDATE ev_capability_bodies SET content_state='REMOVED'",
    'UPDATE ac_executions SET restore_epoch=1',
    "UPDATE ac_executions SET purpose='TASK'",
    "UPDATE ev_training_permits SET execution_id='other'",
  ])('rejects training authorization drift: %s', (mutation) => {
    const { database, store } = fixture();
    database.exec(mutation);
    expect(() => store.reserveExperimentalEffect(claim, 'attempt', 'input')).toThrow('ACTION_EXPERIMENT_EFFECT_CONFLICT');
    expect(database.get('SELECT effect_ref FROM ac_execution_steps')).toEqual({ effect_ref: null });
  });
  it.each(['TRAIN', 'EVALUATE'])('requires a current protected %s trial before reserving a model effect', (purpose) => {
    const { database, store } = fixture();
    database.run("UPDATE ac_executions SET purpose=?,training_permit_id=NULL,experiment_permit_id='trial'", purpose);
    database.run("INSERT INTO ev_evaluations VALUES('evaluation','RUNNING',?)", Date.now() + 60_000);
    database.exec("INSERT INTO ev_capability_trial_results VALUES('execution','trial','evaluation',NULL)");
    expect(() => store.reserveExperimentalEffect(claim, 'attempt', 'input')).not.toThrow();
    database.exec("UPDATE ev_evaluations SET state='CANCELLED'; UPDATE ev_model_attempts SET state='SENT'");
    expect(() => store.sentExperimentalEffect(claim, 'attempt')).toThrow('ACTION_EXPERIMENT_EFFECT_CONFLICT');
  });
  it('retains the exact learner execution and method reference fence', () => {
    const { database, store } = fixture();
    database.exec(`UPDATE ev_training_permits SET permit_kind='LEARNER'; UPDATE ev_capability_bodies SET role='LEARNING_METHOD';
      UPDATE ev_learning_attempts SET execution_id='execution',method_ref_json='{"capabilityRevisionId":"method","digest":"digest"}';`);
    expect(() => store.reserveExperimentalEffect(claim, 'attempt', 'input')).not.toThrow();
    database.exec("UPDATE ev_learning_attempts SET execution_id='foreign'; UPDATE ev_model_attempts SET state='SENT'");
    expect(() => store.sentExperimentalEffect(claim, 'attempt')).toThrow('ACTION_EXPERIMENT_EFFECT_CONFLICT');
  });
});
