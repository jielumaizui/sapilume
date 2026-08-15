import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import {
  adoptStagedDatabase,
  assertCurrentRestoreFence,
  createBackup,
  reconcileStagedRestore,
  sealStagedDatabase,
  stageRestoredDatabase,
} from './backup-restore.js';
import { defaultMigrationsDir } from './paths.js';
import {
  canonicalDataUseScopeJson,
  dataUseScopeAllAny,
} from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';

const directories: string[] = [];
const openDatabases: SqliteDatabase[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-restore-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  while (openDatabases.length > 0) {
    const database = openDatabases.pop()!;
    if (database.isOpen) database.close();
  }
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

function seededDatabase(dataDir: string, installationId: string, grantState: 'granted' | 'revoked') {
  const path = join(dataDir, 'sapilume.db');
  const db = openDatabase(path, 1_000);
  openDatabases.push(db);
  runMigrations(db, defaultMigrationsDir);
  db.run('INSERT INTO app_installations VALUES (?, 43119, 1)', installationId);
  db.run(`INSERT INTO uc_users VALUES ('user-1','zh','done',1,1)`);
  db.run(
    `INSERT INTO se_sources VALUES ('source-1','user-1','FILE',?,NULL,NULL,NULL,1,'ACTIVE',1)`,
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

function deps(dataDir: string, credentials: InMemorySecureCredentialStore) {
  return {
    dataDir,
    dbPath: join(dataDir, 'sapilume.db'),
    credentials,
    migrationsDir: defaultMigrationsDir,
    sqliteBusyTimeoutMs: 1_000,
  };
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
      (operation_id,operation_kind,trigger_id,state,input_digest,priority,created_at_ms,updated_at_ms)
      VALUES ('operation-1','CONSOLIDATION','trigger-1','received','sha256:${'d'.repeat(64)}',0,1,1)`);
    archive.db.run(`INSERT INTO cg_consolidation_cuts
      (cut_id,operation_id,episode_id,subject_key,cut_seq,cut_digest,input_revision_ids_json,
       evidence_span_refs_json,allowed_influence_json,denied_agent_ids_json,created_at_ms)
      VALUES ('restore-cut','operation-1','restore-episode','restore-subject',1,
       'sha256:${'d'.repeat(64)}','["cognition-revision-1","other-revision"]',
       '[{"evidenceSpanId":"restore-span","sourceRevisionId":"revision-1","sourceId":"source-1"}]',
       '["RETRIEVAL"]','[]',1)`);
    new SqliteCognitionRepository(archive.db, new ReadModelStore(archive.db))
      .insertCognitionWithFirstRevision({
        cognitionId: 'cognition-1',
        revisionId: 'cognition-revision-1',
        statement: 'Restored temporal cognition',
        type: 'WorldClaim',
        applicability: {
          summary: 'restore', activities: [], objects: [], toolsTechnologies: [],
          environments: [], audiences: [],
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
    archive.db.run(`INSERT INTO app_cognition_vector_generations
      (generation_id,profile_id,profile_generation,destination_fingerprint,
       capability_fingerprint,model_id,dimension,normalization,permission_id,
       permission_generation,deletion_generation,cognition_watermark,current_head_digest,
       expected_item_count,status,created_at_ms,activated_at_ms)
      VALUES ('archive-vector','profile-archive',1,?,?,'embed-v1',2,'L2','grant-1',
              1,0,1,?,1,'ACTIVE',1,1)`,
    `sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`, 'c'.repeat(64));
    archive.db.run(`INSERT INTO app_cognition_vector_items
      (generation_id,ordinal,cognition_id,revision_id,status,vector,due_at_ms,completed_at_ms)
      VALUES ('archive-vector',0,'cognition-1','cognition-revision-1','COMPLETED',?,1,1)`,
    Buffer.from(new Float32Array([1, 0]).buffer));
    const backup = await createBackup(
      { ...deps(archiveDir, credentials), installationId: 'archive-installation' },
      archive.db,
    );

    const liveDir = temporaryDirectory();
    const live = seededDatabase(liveDir, 'current-installation', 'revoked');
    live.db.run(`INSERT INTO dl_deletion_generations VALUES ('SOURCE','source-1',4,4)`);
    live.db.run(`INSERT INTO dl_deletion_tombstones
      VALUES ('tombstone-1','SOURCE','source-1',4,1,'source-1',4)`);
    live.db.run(`INSERT INTO uc_credential_cleanup_operations
      (cleanup_id,service,account,owner_kind,owner_id,status,due_at_ms,claim_token,lease_until_ms,created_at_ms)
      VALUES ('current-cleanup','test.model','current-old','MODEL_PROFILE','profile-current','CLAIMED',1,'old-claim',2,1)`);
    const staged = await stageRestoredDatabase(deps(liveDir, credentials), backup.path);
    const reconciliation = reconcileStagedRestore({
      staged,
      currentDb: live.db,
      installationId: 'current-installation',
      controlCenterPort: 43119,
    });
    expect(reconciliation.outcome).toBe('merged');
    expect(staged.stagingDb.get('SELECT installation_id FROM app_installations')).toEqual({
      installation_id: 'current-installation',
    });
    expect(staged.stagingDb.get('SELECT state,generation FROM dl_data_use_grants')).toEqual({
      state: 'revoked', generation: 2,
    });
    expect(staged.stagingDb.get(
      `SELECT permission_generation, deletion_generation
       FROM dl_owner_generation_watermarks WHERE metadata_id = 1`,
    )).toEqual(staged.stagingDb.get(
      `SELECT
         (SELECT COALESCE(SUM(current_generation), 0) FROM dl_data_use_generations)
           AS permission_generation,
         (SELECT COALESCE(SUM(generation), 0) FROM dl_deletion_generations)
           AS deletion_generation`,
    ));
    expect(staged.stagingDb.get('SELECT lifecycle_state FROM se_sources')).toEqual({
      lifecycle_state: 'CONTENT_REMOVED',
    });
    expect(staged.stagingDb.get('SELECT payload FROM se_content_objects')).toEqual({ payload: null });
    expect(staged.stagingDb.get('SELECT state FROM cg_operations')).toEqual({ state: 'discarded_by_restore' });
    expect(staged.stagingDb.get(
      `SELECT cut_id AS cutId, operation_id AS operationId FROM cg_consolidation_cuts`,
    )).toEqual({ cutId: 'restore-cut', operationId: 'operation-1' });
    expect(staged.stagingDb.get(
      `SELECT
         (SELECT count(*) FROM app_cognition_vector_generations) AS generations,
         (SELECT count(*) FROM app_cognition_vector_items) AS items`,
    )).toEqual({ generations: 0, items: 0 });
    expect(staged.stagingDb.get(
      `SELECT
         (SELECT count(*) FROM app_garden_operation_contributions) AS operations,
         (SELECT count(*) FROM app_garden_cognition_contributions) AS cognitions`,
    )).toEqual({ operations: 0, cognitions: 0 });
    expect(staged.stagingDb.get(
      `SELECT forming_operations, forming_proposals, active_cognitions, deliverable_influences
       FROM app_garden_summary WHERE summary_id = 1`,
    )).toEqual({
      forming_operations: 0,
      forming_proposals: 0,
      active_cognitions: 0,
      deliverable_influences: 0,
    });
    expect(staged.stagingDb.all(
      `SELECT owner_kind, owner_object_id, status
       FROM app_projection_work_receipts WHERE projection_kind = 'GARDEN'
       ORDER BY owner_watermark`,
    )).toEqual([
      { owner_kind: 'OPERATION', owner_object_id: 'operation-1', status: 'pending' },
      { owner_kind: 'COGNITION', owner_object_id: 'cognition-1', status: 'pending' },
      { owner_kind: 'COGNITION', owner_object_id: 'cognition-1', status: 'scheduled' },
      { owner_kind: 'COGNITION', owner_object_id: 'cognition-1', status: 'scheduled' },
    ]);
    expect(staged.stagingDb.get(
      `SELECT readiness, backlog_count, pending_count
       FROM app_projection_watermarks WHERE projection_kind = 'GARDEN'`,
    )).toEqual({ readiness: 'UPDATING', backlog_count: 2, pending_count: 2 });
    expect(staged.stagingDb.all(
      `SELECT cleanup_id,account,status,claim_token,lease_until_ms,last_error_code
       FROM uc_credential_cleanup_operations ORDER BY cleanup_id`,
    )).toEqual([{
      cleanup_id: 'current-cleanup',
      account: 'current-old',
      status: 'PENDING',
      claim_token: null,
      lease_until_ms: null,
      last_error_code: 'CREDENTIAL_CLEANUP_RESTORED',
    }]);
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
    archive.db.run(`INSERT INTO uc_cognition_model_profiles
      (profile_id,model_role,adapter_kind,endpoint_url,model_id,destination_json,
       credential_ref,credential_fingerprint,limits_json,capability_fingerprint,
       state,generation,created_at_ms,updated_at_ms)
      VALUES ('profile-archive','LLM','OPENAI_COMPATIBLE',
       'https://models.example.com/v1/chat/completions','qwen3',
       '{"scheme":"https","host":"models.example.com","port":443,"basePath":"/v1/chat/completions","tls":"required","proxy":"none","redirect":"deny","transport":"https-fetch/1"}',
       'cred-archive','sha256:aa','{"kind":"LLM","inputBudgetTokens":4096,"outputBudgetTokens":1024,"timeoutMs":30000}','sha256:ff',
       'active',1,1,1)`);
    const backup = await createBackup(
      { ...deps(archiveDir, credentials), installationId: 'archive-installation' },
      archive.db,
    );
    const targetDir = temporaryDirectory();
    const staged = await stageRestoredDatabase(deps(targetDir, credentials), backup.path);
    const result = reconcileStagedRestore({
      staged,
      currentDb: null,
      installationId: 'new-installation',
      controlCenterPort: 43119,
    });
    expect(result.outcome).toBe('default-deny');
    expect(staged.stagingDb.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual({ count: 0 });
    // Default-deny demotes the archived profile to an uncredentialed
    // candidate; the archived capability fingerprint never survives (P2-02A m2).
    expect(staged.stagingDb.get(
      `SELECT state, credential_ref, credential_fingerprint, capability_fingerprint
       FROM uc_cognition_model_profiles WHERE profile_id = 'profile-archive'`,
    )).toEqual({
      state: 'candidate',
      credential_ref: null,
      credential_fingerprint: null,
      capability_fingerprint: null,
    });
    expect(staged.stagingDb.get('SELECT installation_id FROM app_installations')).toEqual({
      installation_id: 'new-installation',
    });
    expect(staged.stagingDb.get(
      `SELECT garden_source_count FROM app_projection_watermarks
       WHERE projection_kind = 'SOURCES'`,
    )).toEqual({ garden_source_count: 1 });
    staged.stagingDb.close();
  });

  it('never removes a destination file that wins the no-clobber publication race', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const dataDir = temporaryDirectory();
    const source = seededDatabase(dataDir, 'source-installation', 'granted');
    const outside = temporaryDirectory();
    const destination = join(outside, 'raced.sapbk');
    let raced = false;

    await expect(createBackup(
      { ...deps(dataDir, credentials), installationId: 'source-installation' },
      source.db,
      destination,
      (progress) => {
        if (!raced && progress.phase === 'SNAPSHOT') {
          writeFileSync(destination, 'other-process', { flag: 'wx' });
          raced = true;
        }
      },
    )).rejects.toThrow();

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

    await expect(createBackup(
      { ...deps(dataDir, credentials), installationId: 'source-installation' },
      source.db,
      destination,
    )).rejects.toMatchObject({ code: 'BACKUP_PATH_INVALID' });
    expect(existsSync(destination)).toBe(false);
  });
});
