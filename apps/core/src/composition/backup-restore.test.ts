import { registerConversationCaptureRestoreCases } from '../test-support/backup-restore-conversation-capture-cases.js';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteEvolutionRepository } from '../adapters/sqlite/evolution-repository.js';
import { openDatabase, SqliteDatabase } from '../adapters/sqlite/database.js';
import { DatabaseChildUnreapedError } from '../adapters/sqlite/database-child-process-supervisor.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { canonicalDataUseScopeJson, dataUseScopeAllAny } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest } from '../modules/evolution/behavior-policy.js';
import { EvolutionConfiguration } from '../modules/evolution/evolution-configuration.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { NeedsAttention } from '../support/needs-attention.js';
import { CognitionHiveReadModel } from '../support/read-models/cognition-hive-read-model.js';
import { CognitionMocReadModel } from '../support/read-models/cognition-moc-read-model.js';
import { CognitionWorkshopReadModel } from '../support/read-models/cognition-workshop-read-model.js';
import { GardenSummaryReadModel } from '../support/read-models/garden-summary-read-model.js';
import { ReadModelMaintenance } from '../support/read-models/read-model-maintenance.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { SourceLibraryReadModel } from '../support/read-models/source-library-read-model.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import {
  adoptStagedDatabase,
  assertCurrentRestoreFence,
  baselineDatabasePhysicalFiles,
  createAuthenticatedRollbackBackup,
  createBackup,
  reconcileStagedRestore,
  recoverInterruptedSwitch,
  sealStagedDatabase,
  stageRestoredDatabase,
  type DatabasePhysicalFiles,
} from './backup-restore.js';
import { windowsDatabasePhysicalFiles } from './database-switch-platform-policy.js';
import { baselineDatabasePlatformPolicy, windowsDatabasePlatformPolicy } from './database-platform-policy.js';
import { defaultMigrationsDir } from './paths.js';

const directories: string[] = [];
const openDatabases: SqliteDatabase[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-restore-'));
  directories.push(directory);
  return directory;
}

it('preserves both generations when precommit and committed markers conflict', () => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const committed = `${databasePath}.pre-restore-committed`;
  writeFileSync(databasePath, 'partial');
  writeFileSync(`${databasePath}.pre-restore`, 'baseline');
  writeFileSync(committed, 'windows-sentinel');

  expect(() => recoverInterruptedSwitch(databasePath)).toThrow('split between precommit and committed');

  expect(readFileSync(databasePath, 'utf8')).toBe('partial');
  expect(readFileSync(`${databasePath}.pre-restore`, 'utf8')).toBe('baseline');
  expect(readFileSync(committed, 'utf8')).toBe('windows-sentinel');
});

it('preserves both file generations when the restore candidate still owns the adopted database', async () => {
  const root = temporaryDirectory();
  const databasePath = join(root, 'sapilume.db');
  const stagingPath = join(root, 'staged.db');
  writeFileSync(databasePath, 'previous');
  writeFileSync(stagingPath, 'candidate');
  const failure = new Error('CANDIDATE_RETIREMENT_INCOMPLETE');
  await expect(
    adoptStagedDatabase(
      databasePath,
      stagingPath,
      () => {
        throw failure;
      },
      () => false,
    ),
  ).rejects.toMatchObject({ cause: failure, databaseFileRollbackSafe: false });
  expect(readFileSync(databasePath, 'utf8')).toBe('candidate');
  expect(readFileSync(`${databasePath}.pre-restore`, 'utf8')).toBe('previous');
  recoverInterruptedSwitch(databasePath);
  expect(readFileSync(databasePath, 'utf8')).toBe('previous');
});

it('keeps the baseline database physical owner on the exact three d0dd members', () => {
  expect(baselineDatabasePhysicalFiles.fileSetPaths('database.db')).toEqual(['database.db', 'database.db-wal', 'database.db-shm']);
});

afterEach(() => {
  vi.restoreAllMocks();
  productionResourceCleanupPolicy.run('backup restore fixture cleanup failed', [
    ...openDatabases.splice(0).map((database) => () => {
      if (database.isOpen) database.close();
    }),
    ...directories.splice(0).map((directory) => () => rmSync(directory, { recursive: true, force: true })),
  ]);
});

function seededDatabase(dataDir: string, installationId: string, grantState: 'granted' | 'revoked') {
  const path = join(dataDir, 'sapilume.db');
  const db = openDatabase(path, 1_000);
  openDatabases.push(db);
  runMigrations(db, defaultMigrationsDir);
  db.run('INSERT INTO app_installations VALUES (?, 43119, 1, NULL, NULL)', installationId);
  db.run(`INSERT INTO uc_users VALUES ('user-1','zh','done',1,1)`);
  db.run(
    `INSERT INTO se_sources (
       source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
       connector_installation_id, native_session_id, source_generation, lifecycle_state, created_at_ms
     ) VALUES ('source-1','user-1','FILE',?,NULL,NULL,NULL,1,'ACTIVE',1)`,
    Buffer.from('origin'),
  );
  db.run(`INSERT INTO se_content_objects VALUES ('content-1',?,7,?,1,NULL)`, 'a'.repeat(64), Buffer.from('private'));
  db.run(`INSERT INTO se_source_revisions
    (source_revision_id,source_id,parent_source_revision_id,revision_seq,revision_kind,completeness,
     content_id,cwd_hint,native_turn_id,permission_generation_observed,deletion_generation_observed,
     occurred_at_ms,captured_at_ms,committed_at_ms)
    VALUES ('revision-1','source-1',NULL,1,'FILE_IMPORTED','COMPLETE','content-1',NULL,NULL,0,0,1,1,1)`);
  db.run(
    `INSERT INTO dl_data_use_grants
      (permission_id,use_kind,user_id,scope_json,state,generation,retention_policy,created_at_ms,updated_at_ms)
     VALUES ('grant-1','NEW_FILE_IMPORT','user-1',?,?,1,'SESSION',1,1)`,
    canonicalDataUseScopeJson(dataUseScopeAllAny()),
    grantState,
  );
  db.run(`UPDATE dl_data_use_generations SET current_generation=1 WHERE use_kind='NEW_FILE_IMPORT'`);
  return { db, path };
}

function seedRestoredEvolution(db: SqliteDatabase): void {
  const settings = new EvolutionConfiguration(new SqliteConfigurationRepository(db));
  settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 3 });
  const bundle = { ...BASELINE_BEHAVIOR_BUNDLE, context: { ...BASELINE_BEHAVIOR_BUNDLE.context, optionalBudgetPercent: 75 as const } };
  db.run(
    `INSERT INTO ev_programme
       (user_id, programme_id, scan_se_seq, scan_grant_digest, last_analysis_day,
        last_analysis_unit_count, budget_day, budget_attempts, next_due_at_ms,
        scan_claim_token, scan_lease_until_ms, created_at_ms, updated_at_ms)
     VALUES ('user-1','restore-programme',1,'old','2026-09-16',12,'2026-09-16',1,1,'old-claim',9999999999999,1,1)`,
  );
  db.run(
    `INSERT INTO ev_candidates
       (candidate_id,programme_id,target,bundle_json,payload_digest,training_evaluation_id,
        prediction_json,rationale_code,binding_json,producer_version,created_at_ms,proposal_expires_at_ms)
     VALUES ('restore-candidate','restore-programme','CONTEXT_SELECTION_V1',?,?,'restore-evaluation','{}','TEST','{}','v1',1,9999999999999)`,
    JSON.stringify(bundle),
    behaviorPolicyDigest(bundle),
  );
  for (const [evaluationId, mode, state] of [['restore-evaluation', 'OFFLINE', 'PASS'] as const, ['restore-shadow', 'SHADOW', 'AWAITING_JUDGMENT'] as const]) {
    db.run(
      `INSERT INTO ev_evaluations
         (evaluation_id,programme_id,mode,intent,target,candidate_id,state,metric_version,
          valid_until_ms,restore_epoch,activation_precondition_json,execution_binding_json,
          input_validity_json,created_at_ms,updated_at_ms)
       VALUES (?,'restore-programme',?,'NEW_CANDIDATE','CONTEXT_SELECTION_V1','restore-candidate',?,
               'v1',9999999999999,0,'{}','{}','{}',1,1)`,
      evaluationId,
      mode,
      state,
    );
    db.run(
      `INSERT INTO ev_evaluation_units
         (evaluation_id,ordinal,unit_id,group_id,split,refs_json,baseline_result_json,candidate_result_json)
       VALUES (?,0,?,'group','TRAINING','{}',?,?)`,
      evaluationId,
      `${evaluationId}-unit`,
      JSON.stringify({ content: 'restored private baseline' }),
      JSON.stringify({ content: 'restored private candidate' }),
    );
  }
  db.run(
    `INSERT INTO ev_policy_state
       (programme_id,slot_kind,slot_id,state,active_candidate_id,active_evaluation_id,active_approval_id,updated_at_ms)
     VALUES ('restore-programme','BEHAVIOR_POLICY','default','ACTIVE','restore-candidate','restore-evaluation','old-approval',1)`,
  );
  db.run(
    `INSERT INTO ev_work (work_id,evaluation_id,kind,state,next_due_at_ms,created_at_ms)
     VALUES ('evaluation:restore-shadow','restore-shadow','EVALUATION','PENDING',1,1)`,
  );
  db.run(
    `INSERT INTO ev_observations
       (observation_id,evaluation_id,candidate_id,kind,state,started_at_ms,ends_at_ms)
     VALUES ('restore-shadow-observation','restore-shadow','restore-candidate','SHADOW','OBSERVING',1,9999999999999)`,
  );
  db.run(
    `INSERT INTO ev_signals
       (programme_id,source_owner,source_id,source_ref,source_version,kind,feedback_id,observed_at_ms,received_at_ms,expires_at_ms)
     VALUES ('restore-programme','SE','source-1','revision-1','1','TASK_OUTCOME','old-feedback',1,1,9999999999999)`,
  );
  db.run(
    `INSERT INTO ev_command_receipts
       (command_id,programme_id,kind,fingerprint,result_ref,command_generation,created_at_ms)
     VALUES ('old-command','restore-programme','ACTIVATE','old','restore-candidate',0,1)`,
  );
  db.run(
    `INSERT INTO ev_nudge_presentations
       (presentation_id,programme_id,candidate_id,prompt_revision,mode,command_id,feedback_ref,presented_at_ms)
     VALUES ('old-presentation','restore-programme','restore-candidate',1,'NORMAL','old-nudge','revision-1',1)`,
  );
}

function deps(dataDir: string, credentials: InMemorySecureCredentialStore) {
  return {
    dataDir,
    dbPath: join(dataDir, 'sapilume.db'),
    credentials,
    migrationsDir: defaultMigrationsDir,
    sqliteBusyTimeoutMs: 1_000,
    physicalFiles: baselineDatabasePhysicalFiles,
  };
}

const windowsRecoveryPolicyWithBaselineOpeners = Object.freeze({
  ...windowsDatabasePlatformPolicy,
  openDatabase: baselineDatabasePlatformPolicy.openDatabase,
  openReadonlyDatabase: baselineDatabasePlatformPolicy.openReadonlyDatabase,
  openTransientScratchDatabase: baselineDatabasePlatformPolicy.openTransientScratchDatabase,
  backupSnapshot: baselineDatabasePlatformPolicy.backupSnapshot,
});

function windowsPhysicalFilesWithJournal(cleaned: string[]): DatabasePhysicalFiles {
  return {
    ...windowsDatabasePhysicalFiles,
    cleanupDatabaseFileSet: (basePath) => {
      writeFileSync(`${basePath}-journal`, 'rollback-journal-residue');
      windowsDatabasePhysicalFiles.cleanupDatabaseFileSet(basePath);
      cleaned.push(basePath);
    },
    cleanupDatabaseFileSetAsync: async (basePath) => {
      writeFileSync(`${basePath}-journal`, 'rollback-journal-residue');
      await windowsDatabasePhysicalFiles.cleanupDatabaseFileSetAsync(basePath);
      cleaned.push(basePath);
    },
  };
}

function failingWindowsPhysicalFiles(calls: string[], failure: Error): DatabasePhysicalFiles {
  return {
    ...windowsDatabasePhysicalFiles,
    cleanupDatabaseFileSet: (basePath) => {
      calls.push('physical');
      windowsDatabasePhysicalFiles.cleanupDatabaseFileSet(basePath);
      throw failure;
    },
  };
}

function failNextDatabaseClose(calls: string[], failure: Error): void {
  const close = SqliteDatabase.prototype.close;
  vi.spyOn(SqliteDatabase.prototype, 'close').mockImplementationOnce(function (this: SqliteDatabase) {
    close.call(this);
    calls.push('close');
    throw failure;
  });
}

function orderedFailures(error: unknown): readonly unknown[] {
  expect(error).toBeInstanceOf(AggregateError);
  return (error as AggregateError).errors;
}

async function drainRestoredReadModels(database: SqliteDatabase, nowMs: number) {
  const store = new ReadModelStore(database);
  const workshop = new CognitionWorkshopReadModel(database);
  const moc = new CognitionMocReadModel(database);
  const maintenance = new ReadModelMaintenance({
    store,
    sources: new SourceLibraryReadModel(database),
    workshop,
    hive: new CognitionHiveReadModel(database),
    moc,
    garden: new GardenSummaryReadModel(database),
    needsAttention: new NeedsAttention(database),
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 10_000,
  });
  for (let quantum = 0; quantum < 100_000; quantum += 1) {
    const claim = maintenance.claimDue(nowMs, 1)[0];
    if (claim === undefined) return { workshop, moc };
    await maintenance.executeClaim(claim, new AbortController().signal);
  }
  throw new Error('restored read-model drain exceeded its 100,000-quantum safety bound');
}

describe('global backup restore reconciliation', () => {
  it('keeps current authorization, unions tombstones, discards archive work, and switches atomically', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const archiveDir = temporaryDirectory();
    const archive = seededDatabase(archiveDir, 'archive-installation', 'granted');
    archive.db.run(`INSERT INTO cg_triggers
      (trigger_id,kind,source_id,source_revision_id,request_id_fingerprint,target_span_refs_json,
       context_span_refs_json,observed_deletion_generation,processor_version,priority,subject_key,window_plan_json,created_at_ms)
      VALUES ('trigger-1','AUTOMATIC_WINDOW','source-1','revision-1',NULL,'[]','[]',0,'v1',0,NULL,NULL,1)`);
    archive.db.run(`INSERT INTO cg_distillation_states
      (subject_key,subject_kind,processor_version,created_at_ms,updated_at_ms)
      VALUES ('restore-subject','CONVERSATION_STREAM','v1',1,1)`);
    archive.db.run(`INSERT INTO cg_conversation_episodes
      (episode_id,subject_key,episode_seq,status,start_seq,end_seq,boundary_reason_code,
       open_claim_span_refs_json,processor_version,created_at_ms,updated_at_ms,closed_at_ms)
      VALUES ('restore-episode','restore-subject',1,'CLOSED',1,1,'RESTORE_TEST','[]','v1',1,1,1)`);
    archive.db.run(`INSERT INTO cg_operations
      (operation_id,operation_kind,model_purpose,trigger_id,state,input_digest,priority,created_at_ms,updated_at_ms)
      VALUES ('operation-1','CONSOLIDATION','COGNITION_CONSOLIDATION','trigger-1','received','sha256:${'d'.repeat(64)}',0,1,1)`);
    archive.db.run(`INSERT INTO cg_consolidation_cuts
      (cut_id,operation_id,episode_id,subject_key,cut_seq,cut_digest,input_revision_ids_json,
       evidence_span_refs_json,allowed_influence_json,denied_agent_ids_json,created_at_ms)
      VALUES ('restore-cut','operation-1','restore-episode','restore-subject',1,
       'sha256:${'d'.repeat(64)}','["cognition-revision-1","other-revision"]',
       '[{"evidenceSpanId":"restore-span","sourceRevisionId":"revision-1","sourceId":"source-1"}]',
       '["RETRIEVAL"]','[]',1)`);
    const archiveCognition = new SqliteCognitionRepository(archive.db, new ReadModelStore(archive.db));
    archiveCognition.insertCognitionWithFirstRevision({
      cognitionId: 'cognition-1',
      revisionId: 'cognition-revision-1',
      statement: 'Restored temporal cognition',
      type: 'WorldClaim',
      applicability: {
        summary: 'restore',
        activities: [],
        objects: [],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
      },
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: {
        kind: 'EFFECTIVE_DURING',
        effectiveFromMs: 9_000_000_000_000,
        expiresAtMs: 9_000_000_001_000,
      },
      uncertainty: 0.1,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: 'operation-1',
      basisSpanRefs: [],
      createdAtMs: 2,
    });
    archiveCognition.insertExplicitCommand({
      commandId: 'restore-command',
      operationId: 'operation-1',
      channel: 'BROWSER',
      kind: 'CORRECT',
      commandText: 'correct the restored cognition',
      useForEvolution: false,
      callerIdempotencyKey: 'restore-command-key',
      agentRegistrationId: null,
      targetHint: {
        kind: 'COGNITION_ID',
        cognitionId: 'cognition-1',
        expectedRevisionId: 'cognition-revision-1',
      },
      targetCognitionId: 'cognition-1',
      finalResult: null,
      finalCognitionId: null,
      finalDetailCode: null,
      notificationDeliveredAtMs: null,
      createdAtMs: 2,
      finalizedAtMs: null,
    });
    const qualityKey = 'e'.repeat(64);
    archive.db.run(
      `INSERT INTO cg_quality_finding_versions (
         finding_key, finding_version, finding_kind, object_kind, object_id,
         cognition_ids_json, status, active_from_ms, condition_digest, detail_json,
         evaluated_at_ms
       ) VALUES (?, 1, 'TEMPORAL_REVIEW', 'COGNITION_REVISION',
                 'cognition-revision-1', '["cognition-1"]', 'OPEN', 9000000000500,
                 ?, '{}', 2)`,
      qualityKey,
      'f'.repeat(64),
    );
    archive.db.run(`INSERT INTO cg_quality_finding_cognitions VALUES (?, 1, 'cognition-1')`, qualityKey);
    archive.db.run(`INSERT INTO cg_quality_finding_heads VALUES (?, 1)`, qualityKey);
    archive.db.run(
      `INSERT INTO cg_quality_current_finding_cognitions
       VALUES ('cognition-1', ?, 1, 'TEMPORAL_REVIEW', 'OPEN', 9000000000500)`,
      qualityKey,
    );
    archive.db.run(`INSERT INTO cg_quality_cognition_summary VALUES ('cognition-1', 1, 9000000000500, 9000000000500)`);
    archive.db.exec(
      `INSERT INTO cg_topics (
         topic_id, display_name, state, suggested_by_operation_id,
         authorized_by_user_id, created_at_ms, updated_at_ms
       ) VALUES ('restore-topic', 'Restored topic', 'CONFIRMED', NULL, 'user-1', 2, 2);
       INSERT INTO cg_topic_memberships (topic_id, cognition_id, created_at_ms)
       VALUES ('restore-topic', 'cognition-1', 2);
       INSERT INTO cg_collections VALUES ('restore-collection', 'Restored collection', 'user-1', 2, 2);
       INSERT INTO cg_collection_items (collection_id, cognition_id, created_at_ms)
       VALUES ('restore-collection', 'cognition-1', 2);
       INSERT INTO app_cognition_workshop_findings (
         finding_key, finding_version, finding_kind, object_kind, object_id,
         cognition_ids_json, detail_json, status, active_from_ms, evaluated_at_ms
       ) VALUES ('stale-quality', 9, 'COVERAGE_GAP', 'COVERAGE_SEGMENT', 'stale',
                 '[]', '{}', 'OPEN', 0, 1);
       INSERT INTO app_cognition_moc_nodes
         (node_kind, node_id, display_name, state, direct_cognition_count, updated_at_ms)
       VALUES ('TOPIC', 'stale-topic', 'Stale topic', 'CONFIRMED', 99, 1);
       UPDATE cg_quality_evaluation_state
       SET status='PROCESSING', claim_token='stale-claim', lease_until_ms=9999999999999,
           sweep_token='stale-sweep', sweep_stage='TEMPORAL_REVIEW'
       WHERE state_id=1;
       INSERT INTO cg_quality_evaluation_seen VALUES ('stale-seen', 'stale-sweep')`,
    );
    archive.db.run(`INSERT INTO app_garden_operation_contributions
      VALUES ('operation-1', 1, 3)`);
    archive.db.run(`INSERT INTO app_garden_cognition_contributions
      VALUES ('stale-cognition', 1, 4, 4, NULL, NULL)`);
    archive.db.run(`UPDATE app_garden_summary
      SET forming_operations=1, forming_proposals=3,
          active_cognitions=1, deliverable_influences=4, updated_at_ms=1`);
    archive.db.run(`INSERT INTO uc_credential_cleanup_operations
      (cleanup_id,service,account,owner_kind,owner_id,status,due_at_ms,created_at_ms)
      VALUES ('archive-cleanup','test.model','archive-old','MODEL_PROFILE','profile-archive','PENDING',1,1)`);
    archive.db.run(`INSERT INTO dl_portable_archive_operations
      (operation_id,user_id,state,format_version,completed_items,total_items,completed_bytes,total_bytes,
       cleanup_state,created_at_ms,expires_at_ms,updated_at_ms)
      VALUES ('restored-portable-cut','user-1','REQUESTED',1,0,0,0,0,'PENDING',1,1000,1)`);
    archive.db.exec(`
      INSERT INTO uc_agent_registrations
        (agent_registration_id, agent_type, agent_instance_key, created_at_ms, updated_at_ms)
      VALUES ('restore-agent', 'opencode', 'restore-instance', 1, 1);
      INSERT INTO ar_run_coordination_records (
        run_id, run_key, turn_id, restore_epoch, revision, fidelity,
        agent_registration_id, connector_installation_id, agent_session_generation,
        native_session_id, native_turn_id, initial_context_eligible,
        context_permission_generation, deletion_generation_observed,
        refresh_limit, context_config_revision, context_timeout_ms, context_max_items, context_max_chars,
        observability, state, created_at_ms, last_observed_at_ms
      ) VALUES (
        'restore-run', 'restore-run-key', 'restore-turn', 0, 1, 'TURN_BOUNDED',
        'restore-agent', 'restore-connector', 1, 'restore-session', 'restore-native-turn', 1,
        0, 0, 2, 0, 1500, 20, 2200, 'OBSERVABLE', 'OPEN', 1, 2
      );
      INSERT INTO ar_context_delivery_results (
        exposure_id, run_id, request_id, attempt_no, request_kind, base_exposure_id,
        request_fingerprint, status, outcome, detail_code, context_pack_identity, duration_ms,
        context_permission_generation, deletion_generation_observed, agent_session_generation,
        handoff, created_at_ms, settled_at_ms
      ) VALUES (
        'restore-exposure-settled', 'restore-run', 'restore-request-settled', 1, 'INITIAL', NULL,
        'restore-fingerprint-settled', 'SETTLED', 'PREPARED', NULL, 'restore-pack-identity', 4,
        0, 0, 1, 'UNCONFIRMED', 1, 1
      );
      INSERT INTO ar_context_delivery_results (
        exposure_id, run_id, request_id, attempt_no, request_kind, base_exposure_id,
        request_fingerprint, status, outcome, detail_code, context_pack_identity, duration_ms,
        context_permission_generation, deletion_generation_observed, agent_session_generation,
        handoff, created_at_ms, settled_at_ms
      ) VALUES (
        'restore-exposure-preparing', 'restore-run', 'restore-request-preparing', 2, 'EXPLICIT_REFRESH',
        'restore-exposure-settled', 'restore-fingerprint-preparing', 'PREPARING', NULL, NULL, NULL, NULL,
        0, 0, 1, 'NOT_ATTEMPTED', 2, NULL
      );
      INSERT INTO ct_context_packs (
        pack_id, pack_identity, request_identity, run_id, exposure_id,
        agent_registration_id, connector_installation_id, agent_session_generation,
        native_session_id, native_turn_id, context_permission_generation,
        deletion_generation_observed, cognition_watermark, renderer_version,
        rendered_content, truncated, evaluated_at_ms, created_at_ms, expires_at_ms,
        evidence_answer_state, evidence_answer_reason_code
      ) VALUES (
        'restore-pack', 'restore-pack-identity', 'restore-pack-request', 'restore-run',
        'restore-exposure-settled', 'restore-agent', 'restore-connector', 1,
        'restore-session', 'restore-native-turn', 0, 0, 0, 'restore-test',
        'restored context', 0, 1, 1, 2592000001, 'EVIDENCE_LIST_ONLY', 'NO_EVIDENCE'
      );
    `);
    archive.db.run(
      `INSERT INTO app_cognition_vector_generations
      (generation_id,profile_id,profile_generation,destination_fingerprint,
       capability_fingerprint,model_id,dimension,normalization,permission_id,
       permission_generation,deletion_generation,cognition_watermark,current_head_digest,
       expected_item_count,status,created_at_ms,activated_at_ms)
      VALUES ('archive-vector','profile-archive',1,?,?,'embed-v1',2,'L2','grant-1',
              1,0,1,?,1,'ACTIVE',1,1)`,
      `sha256:${'a'.repeat(64)}`,
      `sha256:${'b'.repeat(64)}`,
      'c'.repeat(64),
    );
    archive.db.run(
      `INSERT INTO app_cognition_vector_items
      (generation_id,ordinal,cognition_id,revision_id,status,vector,due_at_ms,completed_at_ms)
      VALUES ('archive-vector',0,'cognition-1','cognition-revision-1','COMPLETED',?,1,1)`,
      Buffer.from(new Float32Array([1, 0]).buffer),
    );
    seedRestoredEvolution(archive.db);
    const backup = await createBackup({ ...deps(archiveDir, credentials), installationId: 'archive-installation' }, archive.db);

    const liveDir = temporaryDirectory();
    const live = seededDatabase(liveDir, 'current-installation', 'revoked');
    live.db.run(`INSERT INTO dl_deletion_generations VALUES ('SOURCE','source-1',4,4)`);
    live.db.run(`INSERT INTO dl_deletion_tombstones
      VALUES ('tombstone-1','SOURCE','source-1',4,1,'source-1',4)`);
    live.db.run(`INSERT INTO uc_credential_cleanup_operations
      (cleanup_id,service,account,owner_kind,owner_id,status,due_at_ms,claim_token,lease_until_ms,created_at_ms)
      VALUES ('current-cleanup','test.model','current-old','MODEL_PROFILE','profile-current','CLAIMED',1,'old-claim',2,1)`);
    const staged = await stageRestoredDatabase(deps(liveDir, credentials), backup.path);
    openDatabases.push(staged.stagingDb);
    const reconciliation = reconcileStagedRestore({
      staged,
      currentDb: live.db,
      installationId: 'current-installation',
      controlCenterPort: 43119,
    });
    expect(reconciliation.outcome).toBe('merged');
    const restoredEvolution = new SqliteEvolutionRepository(staged.stagingDb, new EvolutionConfiguration(new SqliteConfigurationRepository(staged.stagingDb)));
    expect(new EvolutionConfiguration(new SqliteConfigurationRepository(staged.stagingDb)).read()).toMatchObject({
      mode: 'ARRANGE_ONLY' as const,
      remoteAttemptBudget: 0,
    });
    expect(restoredEvolution.activeContextPolicy('user-1', Date.now())).toBeNull();
    expect(staged.stagingDb.get('SELECT scan_se_seq, scan_claim_token, next_due_at_ms FROM ev_programme')).toEqual({
      scan_se_seq: 0,
      scan_claim_token: null,
      next_due_at_ms: null,
    });
    expect(staged.stagingDb.get('SELECT COUNT(*) AS count FROM ev_signals')).toEqual({ count: 0 });
    expect(staged.stagingDb.get('SELECT COUNT(*) AS count FROM ev_command_receipts')).toEqual({ count: 0 });
    expect(staged.stagingDb.all<{ state: string }>('SELECT state FROM ev_evaluations')).toEqual([{ state: 'INVALIDATED' }, { state: 'INVALIDATED' }]);
    expect(staged.stagingDb.get('SELECT baseline_result_json, candidate_result_json FROM ev_evaluation_units LIMIT 1')).toEqual({
      baseline_result_json: null,
      candidate_result_json: null,
    });
    expect(staged.stagingDb.get('SELECT state FROM ev_work')).toEqual({ state: 'CANCELLED' });
    expect(staged.stagingDb.get('SELECT state FROM ev_observations')).toEqual({ state: 'INVALIDATED' });
    expect(staged.stagingDb.get('SELECT state, active_candidate_id, previous_candidate_id FROM ev_policy_state')).toEqual({
      state: 'BASELINE',
      active_candidate_id: null,
      previous_candidate_id: null,
    });
    expect(staged.stagingDb.get('SELECT feedback_ref FROM ev_nudge_presentations')).toEqual({ feedback_ref: null });
    expect(staged.stagingDb.get('SELECT installation_id FROM app_installations')).toEqual({
      installation_id: 'current-installation',
    });
    expect(staged.stagingDb.get('SELECT state,generation FROM dl_data_use_grants')).toEqual({
      state: 'revoked',
      generation: 2,
    });
    expect(
      staged.stagingDb.get(
        `SELECT permission_generation, deletion_generation
       FROM dl_owner_generation_watermarks WHERE metadata_id = 1`,
      ),
    ).toEqual(
      staged.stagingDb.get(
        `SELECT
         (SELECT COALESCE(SUM(current_generation), 0) FROM dl_data_use_generations)
           AS permission_generation,
         (SELECT COALESCE(SUM(generation), 0) FROM dl_deletion_generations)
           AS deletion_generation`,
      ),
    );
    expect(staged.stagingDb.get('SELECT lifecycle_state FROM se_sources')).toEqual({
      lifecycle_state: 'CONTENT_REMOVED',
    });
    expect(staged.stagingDb.get('SELECT payload FROM se_content_objects')).toEqual({ payload: null });
    expect(staged.stagingDb.get('SELECT state FROM cg_operations')).toEqual({ state: 'discarded_by_restore' });
    expect(
      staged.stagingDb.get(
        `SELECT state, observability, close_reason AS closeReason, revision
       FROM ar_run_coordination_records WHERE run_id='restore-run'`,
      ),
    ).toEqual({ state: 'ENDED', observability: 'UNOBSERVABLE', closeReason: 'RESTORE', revision: 2 });
    expect(
      staged.stagingDb.get(
        `SELECT status, outcome, detail_code AS detailCode, handoff
       FROM ar_context_delivery_results WHERE exposure_id='restore-exposure-preparing'`,
      ),
    ).toEqual({ status: 'SETTLED', outcome: 'UNAVAILABLE', detailCode: 'RESTORE_INTERRUPTED', handoff: 'NOT_ATTEMPTED' });
    expect(
      staged.stagingDb.get(
        `SELECT invalidation_reason AS reason, invalidated_at_ms IS NOT NULL AS invalidated
       FROM ct_context_packs WHERE pack_id='restore-pack'`,
      ),
    ).toEqual({ reason: 'RESTORED_EPOCH_CHANGED', invalidated: 1 });
    const restoredCognition = new SqliteCognitionRepository(staged.stagingDb, new ReadModelStore(staged.stagingDb));
    expect(restoredCognition.getOperation('operation-1')).toMatchObject({
      state: 'discarded_by_restore',
      lastErrorCode: 'DISCARDED_BY_RESTORE',
    });
    expect(restoredCognition.findCommandByIdempotency('BROWSER', 'restore-command-key')).toMatchObject({
      finalResult: 'REFUSED',
      finalCognitionId: null,
      finalDetailCode: 'DISCARDED_BY_RESTORE',
      finalizedAtMs: expect.any(Number),
    });
    expect(restoredCognition.findActiveCommandByTarget('cognition-1')).toBeNull();
    expect(staged.stagingDb.get('SELECT 1 FROM dl_portable_archive_operations')).toBeUndefined();
    expect(staged.stagingDb.get(`SELECT cut_id AS cutId, operation_id AS operationId FROM cg_consolidation_cuts`)).toEqual({
      cutId: 'restore-cut',
      operationId: 'operation-1',
    });
    expect(
      staged.stagingDb.get(
        `SELECT
         (SELECT count(*) FROM app_cognition_vector_generations) AS generations,
         (SELECT count(*) FROM app_cognition_vector_items) AS items`,
      ),
    ).toEqual({ generations: 0, items: 0 });
    expect(
      staged.stagingDb.get(
        `SELECT
         (SELECT count(*) FROM app_garden_operation_contributions) AS operations,
         (SELECT count(*) FROM app_garden_cognition_contributions) AS cognitions`,
      ),
    ).toEqual({ operations: 0, cognitions: 0 });
    expect(
      staged.stagingDb.get(
        `SELECT forming_operations, forming_proposals, active_cognitions, deliverable_influences
       FROM app_garden_summary WHERE summary_id = 1`,
      ),
    ).toEqual({
      forming_operations: 0,
      forming_proposals: 0,
      active_cognitions: 0,
      deliverable_influences: 0,
    });
    expect(
      staged.stagingDb.all(
        `SELECT owner_kind, owner_object_id, status
       FROM app_projection_work_receipts WHERE projection_kind = 'GARDEN'
       ORDER BY owner_watermark`,
      ),
    ).toEqual([
      { owner_kind: 'OPERATION', owner_object_id: 'operation-1', status: 'pending' },
      { owner_kind: 'COGNITION', owner_object_id: 'cognition-1', status: 'pending' },
      { owner_kind: 'COGNITION', owner_object_id: 'cognition-1', status: 'scheduled' },
      { owner_kind: 'COGNITION', owner_object_id: 'cognition-1', status: 'scheduled' },
    ]);
    expect(
      staged.stagingDb.get(
        `SELECT readiness, backlog_count, pending_count
       FROM app_projection_watermarks WHERE projection_kind = 'GARDEN'`,
      ),
    ).toEqual({ readiness: 'UPDATING', backlog_count: 2, pending_count: 2 });
    expect(
      staged.stagingDb.get(
        `SELECT status, sweep_stage, claim_token,
              (SELECT COUNT(*) FROM cg_quality_evaluation_seen) AS seen_count
       FROM cg_quality_evaluation_state WHERE state_id=1`,
      ),
    ).toEqual({ status: 'PENDING', sweep_stage: 'IDLE', claim_token: null, seen_count: 0 });
    expect(
      staged.stagingDb.get(
        `SELECT
         (SELECT COUNT(*) FROM app_cognition_workshop_findings) AS workshop,
         (SELECT COUNT(*) FROM app_cognition_moc_nodes) AS moc_nodes`,
      ),
    ).toEqual({ workshop: 0, moc_nodes: 0 });
    expect(
      staged.stagingDb.all(
        `SELECT projection_kind, owner_kind, owner_object_id, status, due_at_ms
       FROM app_projection_work_receipts
       WHERE owner_kind IN ('QUALITY_FINDING', 'MOC_TOPIC', 'MOC_COLLECTION')
          OR (projection_kind='HIVE' AND owner_kind='COGNITION' AND status='scheduled'
              AND due_at_ms=9000000000500)
       ORDER BY projection_kind, owner_kind, status`,
      ),
    ).toEqual([
      {
        projection_kind: 'HIVE',
        owner_kind: 'COGNITION',
        owner_object_id: 'cognition-1',
        status: 'scheduled',
        due_at_ms: 9_000_000_000_500,
      },
      {
        projection_kind: 'HIVE',
        owner_kind: 'MOC_COLLECTION',
        owner_object_id: 'restore-collection',
        status: 'pending',
        due_at_ms: expect.any(Number),
      },
      {
        projection_kind: 'HIVE',
        owner_kind: 'MOC_TOPIC',
        owner_object_id: 'restore-topic',
        status: 'pending',
        due_at_ms: expect.any(Number),
      },
      {
        projection_kind: 'WORKSHOP',
        owner_kind: 'QUALITY_FINDING',
        owner_object_id: `${qualityKey}:1`,
        status: 'pending',
        due_at_ms: expect.any(Number),
      },
    ]);
    const restored = await drainRestoredReadModels(staged.stagingDb, Date.now() + 1_000);
    expect(restored.workshop.row('operation-1')).toMatchObject({
      state: 'discarded_by_restore',
      finalResult: 'REFUSED',
      detailCode: 'DISCARDED_BY_RESTORE',
    });
    expect(
      restored.workshop.listQualityFindings({
        limit: 10,
        highSequence: restored.workshop.qualityHighSequence(),
        beforeSequence: Number.MAX_SAFE_INTEGER,
        statuses: [],
      }),
    ).toEqual([expect.objectContaining({ findingKey: qualityKey, findingVersion: 1 })]);
    expect(
      restored.moc
        .nodes({ limit: 10, cursor: null })
        .nodes.map((node) => node.nodeId)
        .sort(),
    ).toEqual(['restore-collection', 'restore-topic']);
    expect(
      staged.stagingDb.get(
        `SELECT state, quality_finding_version FROM app_needs_attention
       WHERE code='COGNITION_QUALITY_FINDING' AND object_key=?`,
        qualityKey,
      ),
    ).toEqual({ state: 'open', quality_finding_version: 1 });
    expect(
      staged.stagingDb.all(
        `SELECT cleanup_id,account,status,claim_token,lease_until_ms,last_error_code
       FROM uc_credential_cleanup_operations ORDER BY cleanup_id`,
      ),
    ).toEqual([
      {
        cleanup_id: 'current-cleanup',
        account: 'current-old',
        status: 'PENDING',
        claim_token: null,
        lease_until_ms: null,
        last_error_code: 'CREDENTIAL_CLEANUP_RESTORED',
      },
    ]);
    assertCurrentRestoreFence(live.db, reconciliation.snapshot!);

    await sealStagedDatabase(staged);
    live.db.close();
    await adoptStagedDatabase(join(liveDir, 'sapilume.db'), staged.stagingPath, (path) => {
      const adopted = openDatabase(path, 1_000);
      expect(adopted.get('SELECT restore_epoch FROM sl_schema_metadata')).toEqual({ restore_epoch: 1 });
      adopted.close();
    });
  });

  it('defaults authorization to deny when no verified current database exists', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const archiveDir = temporaryDirectory();
    const archive = seededDatabase(archiveDir, 'archive-installation', 'granted');
    const destination = JSON.stringify({
      scheme: 'https',
      host: 'models.example.com',
      port: 443,
      basePath: '/v1/chat/completions',
      tls: 'required',
      proxy: 'none',
      redirect: 'deny',
      transport: 'https-fetch/1',
    });
    archive.db.run(`INSERT INTO uc_cognition_model_profiles
      (profile_id,model_role,adapter_kind,endpoint_url,model_id,destination_json,
       credential_ref,credential_fingerprint,limits_json,capability_fingerprint,
       state,generation,created_at_ms,updated_at_ms)
      VALUES ('profile-archive','LLM','OPENAI_COMPATIBLE',
       'https://models.example.com/v1/chat/completions','qwen3',
       '${destination}',
       'cred-archive','sha256:aa','{"kind":"LLM","inputBudgetTokens":4096,"outputBudgetTokens":1024,"timeoutMs":30000}','sha256:ff',
       'active',1,1,1)`);
    seedRestoredEvolution(archive.db);
    const backup = await createBackup({ ...deps(archiveDir, credentials), installationId: 'archive-installation' }, archive.db);
    const targetDir = temporaryDirectory();
    const staged = await stageRestoredDatabase(deps(targetDir, credentials), backup.path);
    openDatabases.push(staged.stagingDb);
    const result = reconcileStagedRestore({
      staged,
      currentDb: null,
      installationId: 'new-installation',
      controlCenterPort: 43119,
    });
    expect(result.outcome).toBe('default-deny');
    expect(new EvolutionConfiguration(new SqliteConfigurationRepository(staged.stagingDb)).read()).toMatchObject({
      mode: 'ARRANGE_ONLY' as const,
      remoteAttemptBudget: 0,
    });
    expect(staged.stagingDb.get('SELECT state, active_candidate_id FROM ev_policy_state')).toEqual({ state: 'BASELINE', active_candidate_id: null });
    expect(staged.stagingDb.get('SELECT state FROM ev_work')).toEqual({ state: 'CANCELLED' });
    expect(staged.stagingDb.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual({ count: 0 });
    // Default-deny demotes the archived profile to an uncredentialed
    // candidate; the archived capability fingerprint never survives (P2-02A m2).
    expect(
      staged.stagingDb.get(
        `SELECT state, credential_ref, credential_fingerprint, capability_fingerprint
       FROM uc_cognition_model_profiles WHERE profile_id = 'profile-archive'`,
      ),
    ).toEqual({
      state: 'candidate',
      credential_ref: null,
      credential_fingerprint: null,
      capability_fingerprint: null,
    });
    expect(staged.stagingDb.get('SELECT installation_id FROM app_installations')).toEqual({
      installation_id: 'new-installation',
    });
    expect(
      staged.stagingDb.get(
        `SELECT garden_source_count FROM app_projection_watermarks
       WHERE projection_kind = 'SOURCES'`,
      ),
    ).toEqual({ garden_source_count: 1 });
    staged.stagingDb.close();
  });

  it('never removes a destination file that wins the no-clobber publication race', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const dataDir = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const outside = temporaryDirectory();
    const destination = join(outside, 'raced.sapbk');
    let raced = false;

    await expect(
      createBackup({ ...deps(dataDir, credentials), installationId: 'source-installation' }, source.db, destination, (progress) => {
        if (!raced && progress.phase === 'SNAPSHOT') {
          writeFileSync(destination, 'other-process', { flag: 'wx' });
          raced = true;
        }
      }),
    ).rejects.toThrow();

    expect(raced).toBe(true);
    expect(readFileSync(destination, 'utf8')).toBe('other-process');
  });

  it('rejects a custom symlink parent whose real directory is inside the data directory', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const dataDir = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const inside = join(dataDir, 'not-an-external-backup');
    mkdirSync(inside);
    const outside = temporaryDirectory();
    const linkedParent = join(outside, 'linked-parent');
    symlinkSync(inside, linkedParent, 'dir');
    const destination = join(linkedParent, 'forbidden.sapbk');

    await expect(createBackup({ ...deps(dataDir, credentials), installationId: 'source-installation' }, source.db, destination)).rejects.toMatchObject({
      code: 'BACKUP_PATH_INVALID',
    });
    expect(existsSync(destination)).toBe(false);
  });

  it.runIf(process.platform === 'win32')('rejects an internal backup target spelled with different case', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const dataDir = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const inside = join(dataDir, 'BackupTarget');
    mkdirSync(inside);
    const destination = join(inside.toUpperCase(), 'forbidden.sapbk');
    await expect(createBackup({ ...deps(dataDir, credentials), installationId: 'source-installation' }, source.db, destination)).rejects.toMatchObject({
      code: 'BACKUP_PATH_INVALID',
    });
    expect(existsSync(destination)).toBe(false);
  });

  it('releases the live SQLite page cache after snapshot before validating and encrypting it', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const dataDir = temporaryDirectory();
    const destinationRoot = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const pragmas = vi.spyOn(source.db, 'pragmaValue');
    let releasedBeforeValidation = false;

    await createBackup(
      { ...deps(dataDir, credentials), installationId: 'source-installation' },
      source.db,
      join(destinationRoot, 'snapshot.sapbk'),
      (progress) => {
        if (progress.phase === 'VALIDATE') releasedBeforeValidation = pragmas.mock.calls.some(([name]) => name === 'shrink_memory');
      },
    );

    expect(releasedBeforeValidation).toBe(true);
    expect(pragmas.mock.calls.filter(([name]) => name === 'shrink_memory')).toHaveLength(1);
  });

  it('routes ordinary snapshot cleanup through the required physical owner', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const dataDir = temporaryDirectory();
    const destinationRoot = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const cleaned: string[] = [];

    await createBackup(
      {
        ...deps(dataDir, credentials),
        installationId: 'source-installation',
        physicalFiles: windowsPhysicalFilesWithJournal(cleaned),
      },
      source.db,
      join(destinationRoot, 'snapshot.sapbk'),
    );

    expect(cleaned).toHaveLength(1);
    for (const path of windowsDatabasePhysicalFiles.fileSetPaths(cleaned[0]!)) expect(existsSync(path)).toBe(false);
  });

  it('awaits the physical owner async cleanup after a successful backup', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const dataDir = temporaryDirectory();
    const destinationRoot = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const cleaned: string[] = [];
    await createBackup(
      {
        ...deps(dataDir, credentials),
        installationId: 'source-installation',
        physicalFiles: {
          ...baselineDatabasePhysicalFiles,
          cleanupDatabaseFileSet: () => {
            throw new Error('synchronous snapshot cleanup blocked the caller');
          },
          cleanupDatabaseFileSetAsync: async (path) => {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            await baselineDatabasePhysicalFiles.cleanupDatabaseFileSetAsync(path);
            cleaned.push(path);
          },
        },
      },
      source.db,
      join(destinationRoot, 'snapshot.sapbk'),
    );
    expect(cleaned).toHaveLength(1);
    expect(existsSync(cleaned[0]!)).toBe(false);
  });

  it('finalizes the closed rollback snapshot through the injected security owner before authentication', async () => {
    const dataDir = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const snapshotLeaf = '.sapilume-package-snapshot-03c22714-745a-4bbd-92aa-6ca0af814a58.db';
    const snapshotPath = join(dataDir, snapshotLeaf);
    const finalized: string[] = [];
    const cleaned: string[] = [];

    await createAuthenticatedRollbackBackup({
      liveDatabase: source.db,
      snapshotSecurity: {
        finalizeClosedSnapshot(path) {
          expect(existsSync(path)).toBe(true);
          finalized.push(path);
        },
      },
      physicalFiles: windowsPhysicalFilesWithJournal(cleaned),
      scratchRoot: dataDir,
      snapshotLeaf,
      archivePath: join(dataDir, 'rollback.sapbk'),
      key: Buffer.alloc(32, 0x61),
      installationId: 'source-installation',
      createdAtMs: 10,
    });

    expect(finalized).toEqual([snapshotPath]);
    expect(cleaned).toEqual([snapshotPath]);
    expect(existsSync(snapshotPath)).toBe(false);
    expect(existsSync(`${snapshotPath}-journal`)).toBe(false);
  });

  it('cleans an unpublished rollback snapshot when its injected finalizer fails', async () => {
    const dataDir = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const snapshotLeaf = '.sapilume-package-snapshot-03c22714-745a-4bbd-92aa-6ca0af814a58.db';
    const snapshotPath = join(dataDir, snapshotLeaf);
    const archivePath = join(dataDir, 'rollback.sapbk');
    const cleaned: string[] = [];

    await expect(
      createAuthenticatedRollbackBackup({
        liveDatabase: source.db,
        snapshotSecurity: {
          finalizeClosedSnapshot() {
            throw new Error('snapshot finalization failed');
          },
        },
        physicalFiles: windowsPhysicalFilesWithJournal(cleaned),
        scratchRoot: dataDir,
        snapshotLeaf,
        archivePath,
        key: Buffer.alloc(32, 0x61),
        installationId: 'source-installation',
        createdAtMs: 10,
      }),
    ).rejects.toThrow('snapshot finalization failed');
    expect(cleaned).toEqual([snapshotPath]);
    expect(existsSync(snapshotPath)).toBe(false);
    expect(existsSync(`${snapshotPath}-journal`)).toBe(false);
    expect(existsSync(archivePath)).toBe(false);
  });

  it('uses the required physical owner when restore staging fails before the caller receives a handle', async () => {
    const dataDir = temporaryDirectory();
    const credentials = new InMemorySecureCredentialStore();
    const archivePath = join(dataDir, 'invalid.sapbk');
    const cleaned: string[] = [];
    writeFileSync(archivePath, 'not an authenticated archive');

    await expect(
      stageRestoredDatabase({ ...deps(dataDir, credentials), physicalFiles: windowsPhysicalFilesWithJournal(cleaned) }, archivePath),
    ).rejects.toThrow();

    expect(cleaned).toHaveLength(1);
    expect(cleaned[0]).toMatch(/[\\/]\.sapilume-restore-[a-f0-9-]+\.db$/u);
    for (const path of windowsDatabasePhysicalFiles.fileSetPaths(cleaned[0]!)) expect(existsSync(path)).toBe(false);
  });

  it('keeps the rollback failure first when physical cleanup also fails', async () => {
    const dataDir = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const primary = new Error('snapshot finalization failed');
    const cleanupFailure = new Error('snapshot physical cleanup failed');
    let caught: unknown;

    try {
      await createAuthenticatedRollbackBackup({
        liveDatabase: source.db,
        snapshotSecurity: {
          finalizeClosedSnapshot() {
            throw primary;
          },
        },
        physicalFiles: {
          ...baselineDatabasePhysicalFiles,
          cleanupDatabaseFileSet: () => {
            throw cleanupFailure;
          },
        },
        databasePolicy: windowsRecoveryPolicyWithBaselineOpeners,
        scratchRoot: dataDir,
        snapshotLeaf: '.sapilume-package-snapshot-03c22714-745a-4bbd-92aa-6ca0af814a58.db',
        archivePath: join(dataDir, 'rollback.sapbk'),
        key: Buffer.alloc(32, 0x61),
        installationId: 'source-installation',
        createdAtMs: 10,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toEqual([primary, cleanupFailure]);
  });

  it.runIf(process.platform === 'win32')('keeps rollback validation, close and physical cleanup failures in causal order', async () => {
    const dataDir = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const closeFailure = new Error('rollback validation close failed');
    const physicalFailure = new Error('rollback physical cleanup failed');
    const calls: string[] = [];
    failNextDatabaseClose(calls, closeFailure);
    let caught: unknown;

    try {
      await createAuthenticatedRollbackBackup({
        liveDatabase: source.db,
        snapshotSecurity: { finalizeClosedSnapshot() {} },
        physicalFiles: failingWindowsPhysicalFiles(calls, physicalFailure),
        databasePolicy: windowsRecoveryPolicyWithBaselineOpeners,
        scratchRoot: dataDir,
        snapshotLeaf: '.sapilume-package-snapshot-03c22714-745a-4bbd-92aa-6ca0af814a58.db',
        archivePath: join(dataDir, 'rollback.sapbk'),
        key: Buffer.alloc(32, 0x61),
        installationId: 'different-installation',
        createdAtMs: 10,
      });
    } catch (error) {
      caught = error;
    }

    const failures = orderedFailures(caught);
    expect(failures).toHaveLength(3);
    expect(failures[0]).toMatchObject({ message: expect.stringContaining('installation identity does not match the active runtime') });
    expect(failures.slice(1)).toEqual([closeFailure, physicalFailure]);
    expect(calls).toEqual(['close', 'physical']);
  });

  it.runIf(process.platform === 'win32')('keeps create validation, close and physical cleanup failures in causal order', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const dataDir = temporaryDirectory();
    const destinationRoot = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const closeFailure = new Error('create validation close failed');
    const physicalFailure = new Error('create physical cleanup failed');
    const calls: string[] = [];
    failNextDatabaseClose(calls, closeFailure);
    let caught: unknown;

    try {
      await createBackup(
        {
          ...deps(dataDir, credentials),
          installationId: 'different-installation',
          physicalFiles: failingWindowsPhysicalFiles(calls, physicalFailure),
          databasePolicy: windowsRecoveryPolicyWithBaselineOpeners,
        },
        source.db,
        join(destinationRoot, 'snapshot.sapbk'),
      );
    } catch (error) {
      caught = error;
    }

    const failures = orderedFailures(caught);
    expect(failures).toHaveLength(3);
    expect(failures[0]).toMatchObject({ message: expect.stringContaining('installation identity does not match the active runtime') });
    expect(failures.slice(1)).toEqual([closeFailure, physicalFailure]);
    expect(calls).toEqual(['close', 'physical']);
  });

  it.runIf(process.platform === 'win32')('keeps staged validation, close and physical cleanup failures in causal order', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const sourceDir = temporaryDirectory();
    const targetDir = temporaryDirectory();
    const destinationRoot = temporaryDirectory();
    const alteredMigrations = join(temporaryDirectory(), 'migrations');
    const source = seededDatabase(sourceDir, 'source-installation', 'granted');
    const backup = await createBackup(
      { ...deps(sourceDir, credentials), installationId: 'source-installation' },
      source.db,
      join(destinationRoot, 'source.sapbk'),
    );
    cpSync(defaultMigrationsDir, alteredMigrations, { recursive: true });
    appendFileSync(join(alteredMigrations, '0001_global_baseline.sql'), '\n-- injected checksum mismatch\n');
    const closeFailure = new Error('staged validation close failed');
    const physicalFailure = new Error('staged physical cleanup failed');
    const calls: string[] = [];
    failNextDatabaseClose(calls, closeFailure);
    let caught: unknown;

    try {
      await stageRestoredDatabase(
        {
          ...deps(targetDir, credentials),
          migrationsDir: alteredMigrations,
          physicalFiles: failingWindowsPhysicalFiles(calls, physicalFailure),
          databasePolicy: windowsRecoveryPolicyWithBaselineOpeners,
        },
        backup.path,
      );
    } catch (error) {
      caught = error;
    }

    const failures = orderedFailures(caught);
    expect(failures).toHaveLength(3);
    expect(failures[0]).toMatchObject({ message: expect.stringContaining('checksum') });
    expect(failures.slice(1)).toEqual([closeFailure, physicalFailure]);
    expect(calls).toEqual(['close', 'physical']);
  });

  it.runIf(process.platform === 'win32')('does not unlink a create-backup snapshot before its child is reaped', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const dataDir = temporaryDirectory();
    const outside = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    let resolveSettlement!: () => void;
    const settlement = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });
    vi.spyOn(source.db, 'backup').mockImplementation(async (path) => {
      writeFileSync(path, 'partial backup');
      void settlement.then(() => rmSync(path, { force: true }));
      throw new DatabaseChildUnreapedError('BACKUP', settlement, new Error('SQLITE_BACKUP_PROCESS_TIMEOUT'));
    });

    await expect(
      createBackup(
        {
          ...deps(dataDir, credentials),
          installationId: 'source-installation',
          databasePolicy: windowsRecoveryPolicyWithBaselineOpeners,
        },
        source.db,
        join(outside, 'retained.sapbk'),
      ),
    ).rejects.toThrow('SQLITE_BACKUP_PROCESS_UNREAPED');
    const retained = readdirSync(dataDir).filter((name) => name.startsWith('.sapilume-snapshot-'));
    expect(retained).toHaveLength(1);
    expect(existsSync(join(dataDir, retained[0]!))).toBe(true);

    resolveSettlement();
    await settlement;
    await Promise.resolve();
    expect(existsSync(join(dataDir, retained[0]!))).toBe(false);
  });

  it.runIf(process.platform === 'win32')('does not unlink a rollback snapshot before its child is reaped', async () => {
    const dataDir = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const snapshotLeaf = '.sapilume-package-snapshot-03c22714-745a-4bbd-92aa-6ca0af814a58.db';
    const snapshotPath = join(dataDir, snapshotLeaf);
    const finalizeClosedSnapshot = vi.fn();
    let resolveSettlement!: () => void;
    const settlement = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });
    vi.spyOn(source.db, 'backup').mockImplementation(async (path) => {
      writeFileSync(path, 'partial rollback');
      void settlement.then(() => rmSync(path, { force: true }));
      throw new DatabaseChildUnreapedError('BACKUP', settlement, new Error('SQLITE_BACKUP_PROCESS_TIMEOUT'));
    });

    await expect(
      createAuthenticatedRollbackBackup({
        liveDatabase: source.db,
        snapshotSecurity: { finalizeClosedSnapshot },
        physicalFiles: baselineDatabasePhysicalFiles,
        databasePolicy: windowsRecoveryPolicyWithBaselineOpeners,
        scratchRoot: dataDir,
        snapshotLeaf,
        archivePath: join(dataDir, 'rollback.sapbk'),
        key: Buffer.alloc(32, 0x61),
        installationId: 'source-installation',
        createdAtMs: 10,
      }),
    ).rejects.toThrow('SQLITE_BACKUP_PROCESS_UNREAPED');
    expect(finalizeClosedSnapshot).not.toHaveBeenCalled();
    expect(existsSync(snapshotPath)).toBe(true);

    resolveSettlement();
    await settlement;
    await Promise.resolve();
    expect(existsSync(snapshotPath)).toBe(false);
  });
});

registerConversationCaptureRestoreCases((installationId, grantState) => seededDatabase(temporaryDirectory(), installationId, grantState));
