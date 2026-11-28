import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { createSourceEvidencePersistenceComposition } from '../../composition/source-evidence-persistence-composition.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);
const scope = {
  userId: 'synthetic-user',
  agentRegistrationId: 'synthetic-agent',
  connectorInstallationId: 'synthetic-installation',
  nativeSessionId: 'synthetic-session',
};
it.each(['50000', '9007199254740993', '9223372036854775807'])(
  'preserves populated pre-message identities and exact allocator %s through rollback and migration',
  (high) => {
    const migrations = harness.temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_/u.test(name) && Number(name.slice(0, 4)) <= 71))
      copyFileSync(join(defaultMigrationsDir, name), join(migrations, name));
    const db = harness.databaseAt(join(harness.temporaryDirectory(), 'synthetic.db'));
    expect(runMigrations(db, migrations)).toHaveLength(71);
    db.exec(
      "INSERT INTO uc_users VALUES ('synthetic-user','en','done',1,1); INSERT INTO uc_agent_registrations VALUES ('synthetic-agent','workbuddy','primary',1,1)",
    );
    const { repository } = createSourceEvidencePersistenceComposition(db, new ReadModelStore(db), process.platform);
    const source = repository.transact(() => repository.ensureConversationSource(scope));
    const digest = createHash('sha256').update('synthetic-original').digest('hex');
    db.run(
      `INSERT INTO se_connector_turns (connector_turn_id,agent_registration_id,connector_installation_id,native_session_id,native_turn_id,event_kind,
    agent_session_generation_observed,permission_generation_observed,deletion_generation_observed,
    payload_sha256,captured_at_ms,capture_source_id,accepted_at_ms)
    VALUES ('original-turn',?,?,?,'native-turn','USER_PROMPT_SUBMITTED',1,1,0,?,1,?,1)`,
      scope.agentRegistrationId,
      scope.connectorInstallationId,
      scope.nativeSessionId,
      digest,
      source.sourceId,
    );
    db.run("UPDATE sqlite_sequence SET seq=CAST(? AS INTEGER) WHERE name='se_connector_turns'", high);
    const old = db.all('SELECT * FROM se_connector_turns');
    db.exec(
      `CREATE TRIGGER synthetic_migration_rejection BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version=72 BEGIN SELECT RAISE(ABORT,'synthetic migration failure'); END`,
    );
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('synthetic migration failure');
    expect(db.all('SELECT * FROM se_connector_turns')).toEqual(old);
    db.exec('DROP TRIGGER synthetic_migration_rejection');
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([72, 73, 74, 75]);
    const migrated = db.all<Record<string, unknown>>('SELECT * FROM se_connector_turns').map(({ native_event_json, native_event_key, ...row }) => {
      expect(native_event_json).toBeNull();
      expect(native_event_key).toBe('');
      return row;
    });
    expect(migrated).toEqual(old);
    expect(db.get("SELECT CAST(seq AS TEXT) AS seq FROM sqlite_sequence WHERE name='se_connector_turns'")).toEqual({ seq: high });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    const evidence = new SourceEvidence(repository, { deletionBarrierFor: () => null });
    expect(evidence.connectorCapture.findEvent({ ...scope, nativeTurnId: 'native-turn', eventKind: 'USER_PROMPT_SUBMITTED' })?.payloadSha256).toBe(
      `sha256:${digest}`,
    );
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([]);
  },
);
