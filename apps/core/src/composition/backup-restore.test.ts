import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteConnectorInboxRepository } from '../adapters/sqlite/connector-inbox-repository.js';
import { SqliteAgentRuntimeRepository } from '../adapters/sqlite/agent-runtime-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import {
  SqliteInstallationRepository,
  SqliteSettingsRepository,
} from '../adapters/sqlite/installation-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { SqliteWebSessionRepository } from '../adapters/sqlite/web-session-repository.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { sourceTargetKey } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import {
  BackupArchiveInvalid,
  BackupKeyMissing,
  decodeBackupArchive,
  encodeBackupArchive,
  ensureBackupKey,
} from './backup-archive.js';
import {
  BackupPathInvalid,
  RestoreMayReintroduceOldData,
  adoptStagedDatabase,
  applyCurrentSafetyStateOrDefaultDeny,
  cleanupStagedRestore,
  createBackup,
  recoverInterruptedSwitch,
  sealStagedDatabase,
  stageRestoredDatabase,
  sweepBackupScratchFiles,
  type BackupCreateDeps,
} from './backup-restore.js';
import { defaultMigrationsDir } from './paths.js';

const tempDirs: string[] = [];
const openDbs: SqliteDatabase[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop() as SqliteDatabase;
    if (db.isOpen) {
      db.close();
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-backup-'));
  tempDirs.push(dir);
  return dir;
}

function buildDatabase(dir: string, migrationsDir: string = defaultMigrationsDir): SqliteDatabase {
  const db = openDatabase(join(dir, 'sapilume.db'), 1000);
  runMigrations(db, migrationsDir);
  openDbs.push(db);
  return db;
}

function makeDeps(dataDir: string, credentials: InMemorySecureCredentialStore): BackupCreateDeps {
  return {
    dataDir,
    dbPath: join(dataDir, 'sapilume.db'),
    credentials,
    installationId: 'installation-test',
    migrationsDir: defaultMigrationsDir,
    sqliteBusyTimeoutMs: 1000,
  };
}

interface Seeded {
  userControl: UserControl;
  dataLifecycle: DataLifecycle;
  sourceEvidence: SourceEvidence;
  registrationId: string;
  projectId: string;
}

function seedDomain(db: SqliteDatabase): Seeded {
  const userControl = new UserControl(new SqliteUserControlRepository(db));
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
  const sourceEvidence = new SourceEvidence(
    new SqliteSourceEvidenceRepository(db),
    dataLifecycle,
  );
  // Mirror the production participant order (inbox → runtime → evidence).
  const inbox = new SqliteConnectorInboxRepository(db);
  const arRepository = new SqliteAgentRuntimeRepository(db);
  const inboxParticipant = {
    propagateSourceDeletion(agentRegistrationId: string, nativeSessionId: string): void {
      const barrier = dataLifecycle.deletionBarrierFor(
        'source',
        sourceTargetKey(agentRegistrationId, nativeSessionId),
      );
      if (barrier !== null) {
        inbox.applyTombstone(agentRegistrationId, nativeSessionId, barrier.generation);
      }
    },
  };
  const runtimeParticipant = {
    propagateSourceDeletion(agentRegistrationId: string, nativeSessionId: string): void {
      arRepository.deleteRunsForNativeSession(agentRegistrationId, nativeSessionId);
    },
  };
  dataLifecycle.attachLifecycle(
    [inboxParticipant, runtimeParticipant, sourceEvidence],
    sourceEvidence,
  );
  const projectId = userControl.createProject('Alpha').projectId;
  const registrationId = userControl.registerAgent('codex', 'enabled').agentRegistrationId;
  return { userControl, dataLifecycle, sourceEvidence, registrationId, projectId };
}

function sha256(payload: string): string {
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function reopenRestored(deps: BackupCreateDeps): SqliteDatabase {
  const restored = openDatabase(deps.dbPath, 1000);
  openDbs.push(restored);
  return restored;
}

describe('createBackup', () => {
  it('creates an encrypted online snapshot that stages correctly', async () => {
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const db = buildDatabase(dir);
    const seeded = seedDomain(db);
    seeded.dataLifecycle.grantUse('NEW_CONVERSATION_CAPTURE');
    const destination = join(makeDir(), 'manual-backup.sapbk');

    const result = await createBackup(makeDeps(dir, credentials), db, destination);
    expect(result.path).toBe(destination);
    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(existsSync(destination)).toBe(true);

    const staged = await stageRestoredDatabase(makeDeps(dir, credentials), destination);
    expect(staged.preview.inventory.projects).toBe(1);
    const projects = new SqliteUserControlRepository(staged.stagingDb);
    expect(projects.listProjects().map((project) => project.name)).toEqual(['Alpha']);
    staged.stagingDb.close();
    cleanupStagedRestore(staged.stagingPath);
  });

  it('carries pending inbox events with payloads into the archive', async () => {
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const db = buildDatabase(dir);
    const seeded = seedDomain(db);
    const inbox = new SqliteConnectorInboxRepository(db);
    inbox.insertAccepted({
      identityKey: 'identity-1',
      agentRegistrationId: seeded.registrationId,
      agentSessionGeneration: 1,
      projectId: seeded.projectId,
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeSessionId: 'native-1',
      nativeTurnId: 'turn-1',
      stopCycle: null,
      stopHookActive: null,
      bridgeRequestId: 'bridge-1',
      payloadSha256: sha256('pending-payload-marker'),
      payload: 'pending-payload-marker',
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
    });

    const result = await createBackup(makeDeps(dir, credentials), db, undefined);
    expect(result.path.startsWith(join(dir, 'backups'))).toBe(true);

    const key = await ensureBackupKey(credentials);
    const decoded = decodeBackupArchive(key, readFileSync(result.path), 999);
    expect(decoded.manifest.inventory.pendingInboxEvents).toBe(1);
    const stagedPath = join(makeDir(), 'staged.db');
    writeFileSync(stagedPath, decoded.databaseBytes);
    const stagedDb = openDatabase(stagedPath, 1000);
    openDbs.push(stagedDb);
    const stagedInbox = new SqliteConnectorInboxRepository(stagedDb);
    expect(stagedInbox.findByIdentityKey('identity-1')).toMatchObject({
      status: 'accepted',
      payload: 'pending-payload-marker',
    });
  });

  it('never lets secrets enter the archive', async () => {
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const controlCenterSecret = `control-center-secret-${randomUUID()}`;
    const connectorSecret = `connector-secret-${randomUUID()}`;
    const bindingSecret = `binding-secret-${randomUUID()}`;
    await credentials.create('com.sapilume.control-center.bootstrap', 'installation-test', controlCenterSecret);
    await credentials.create('com.sapilume.connector.bootstrap', 'installation-test', connectorSecret);
    await credentials.create('com.sapilume.agent-binding', 'binding-1', bindingSecret);

    const db = buildDatabase(dir);
    seedDomain(db);
    const result = await createBackup(makeDeps(dir, credentials), db, undefined);

    const archive = readFileSync(result.path);
    const key = await ensureBackupKey(credentials);
    const plaintext = decodeBackupArchive(key, archive, 999).databaseBytes;
    for (const secret of [controlCenterSecret, connectorSecret, bindingSecret]) {
      expect(archive.includes(secret)).toBe(false);
      expect(plaintext.includes(secret)).toBe(false);
    }
  });

  it('rejects destinations inside the data directory or over an existing file', async () => {
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const db = buildDatabase(dir);
    const deps = makeDeps(dir, credentials);

    await expect(createBackup(deps, db, join(dir, 'evil.sapbk'))).rejects.toThrow(
      BackupPathInvalid,
    );
    await expect(createBackup(deps, db, 'relative/path.sapbk')).rejects.toThrow(
      BackupPathInvalid,
    );
    const existing = join(makeDir(), 'occupied.sapbk');
    writeFileSync(existing, 'already here');
    await expect(createBackup(deps, db, existing)).rejects.toThrow(BackupPathInvalid);
    await expect(createBackup(deps, db, join(makeDir(), 'wrong-extension.bin'))).rejects.toThrow(
      BackupPathInvalid,
    );
    // The default managed location stays inside dataDir/backups and works.
    const created = await createBackup(deps, db, undefined);
    expect(existsSync(created.path)).toBe(true);
  });

  it('rotates managed backups so the data directory cannot grow unboundedly', async () => {
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const db = buildDatabase(dir);
    const deps = makeDeps(dir, credentials);
    const backupsDir = join(dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    // Pre-seed the managed rotation with the maximum number of old archives.
    for (let index = 0; index < 10; index += 1) {
      writeFileSync(join(backupsDir, `sapilume-backup-old-${String(index).padStart(2, '0')}.sapbk`), 'x');
    }
    await createBackup(deps, db, undefined);
    const managed = readdirSync(backupsDir).filter((name) => name.endsWith('.sapbk'));
    expect(managed.length).toBe(10);
    expect(managed.some((name) => name.includes('old-00'))).toBe(false);
  });
});

describe('stageRestoredDatabase', () => {
  it('fails closed when the backup key is missing and leaves no staging files', async () => {
    const foreignCredentials = new InMemorySecureCredentialStore();
    const sourceDir = makeDir();
    const sourceDb = buildDatabase(sourceDir);
    const backup = await createBackup(
      makeDeps(sourceDir, foreignCredentials),
      sourceDb,
      undefined,
    );

    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    await expect(stageRestoredDatabase(makeDeps(dir, credentials), backup.path)).rejects.toThrow(
      BackupKeyMissing,
    );
    expect(readdirSync(dir)).toEqual([]);
  });

  it('rejects a corrupted archive without touching the current database', async () => {
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const db = buildDatabase(dir);
    const seeded = seedDomain(db);
    const backup = await createBackup(makeDeps(dir, credentials), db, undefined);
    const bytes = readFileSync(backup.path);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) ^ 0xff;
    writeFileSync(backup.path, bytes);

    await expect(stageRestoredDatabase(makeDeps(dir, credentials), backup.path)).rejects.toThrow(
      BackupArchiveInvalid,
    );
    expect(seeded.userControl.listProjects().map((project) => project.name)).toEqual(['Alpha']);
  });

  it('rejects a decryptable archive whose payload is not a database', async () => {
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const db = buildDatabase(dir);
    await createBackup(makeDeps(dir, credentials), db, undefined); // create the key
    const key = await ensureBackupKey(credentials);
    const forged = encodeBackupArchive(
      key,
      {
        formatVersion: 1,
        createdAtMs: Date.now(),
        installationId: 'installation-test',
        maxMigrationVersion: 1,
        inventory: {
          projects: 0,
          sources: 0,
          sourceRevisions: 0,
          pendingInboxEvents: 0,
          deletionTombstones: 0,
        },
      },
      Buffer.alloc(0),
    );
    const forgedPath = join(makeDir(), 'empty-payload.sapbk');
    writeFileSync(forgedPath, forged);
    await expect(stageRestoredDatabase(makeDeps(dir, credentials), forgedPath)).rejects.toThrow(
      BackupArchiveInvalid,
    );
  });

  it('rejects a backup from a newer build', async () => {
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const db = buildDatabase(dir);
    seedDomain(db);
    const backup = await createBackup(makeDeps(dir, credentials), db, undefined);

    const key = await ensureBackupKey(credentials);
    const decoded = decodeBackupArchive(key, readFileSync(backup.path), 999);
    const forged = encodeBackupArchive(
      key,
      { ...decoded.manifest, maxMigrationVersion: 999 },
      decoded.databaseBytes,
    );
    const forgedPath = join(makeDir(), 'forged.sapbk');
    writeFileSync(forgedPath, forged);

    await expect(stageRestoredDatabase(makeDeps(dir, credentials), forgedPath)).rejects.toMatchObject(
      { code: 'BACKUP_ARCHIVE_INCOMPATIBLE' },
    );
  });

  it('restores a backup taken on an older schema version by migrating the staging copy', async () => {
    // Fabricate a v7 archive: a database built only up to migration 0007
    // (pre-evidence schema), encoded directly. createBackup itself always runs
    // against a fully migrated live database, so the old-schema artifact is
    // constructed by hand here.
    const oldMigrations = makeDir();
    for (const file of readdirSync(defaultMigrationsDir)) {
      const version = Number(file.slice(0, 4));
      if (version <= 7) {
        copyFileSync(join(defaultMigrationsDir, file), join(oldMigrations, file));
      }
    }
    const sourceDir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const sourceDb = buildDatabase(sourceDir, oldMigrations);
    const sourceUserControl = new UserControl(new SqliteUserControlRepository(sourceDb));
    sourceUserControl.createProject('legacy-project');
    sourceDb.close();
    const key = await ensureBackupKey(credentials);
    const archive = encodeBackupArchive(
      key,
      {
        formatVersion: 1,
        createdAtMs: Date.now(),
        installationId: 'installation-legacy',
        maxMigrationVersion: 7,
        inventory: {
          projects: 1,
          sources: 0,
          sourceRevisions: 0,
          pendingInboxEvents: 0,
          deletionTombstones: 0,
        },
      },
      readFileSync(join(sourceDir, 'sapilume.db')),
    );
    const archivePath = join(makeDir(), 'legacy.sapbk');
    writeFileSync(archivePath, archive);

    // The current build is newer: staging must be migrated before any merge
    // touches tables the old schema does not have.
    const targetDir = makeDir();
    const targetDb = buildDatabase(targetDir);
    const deps = makeDeps(targetDir, credentials);
    const staged = await stageRestoredDatabase(deps, archivePath);
    const outcome = applyCurrentSafetyStateOrDefaultDeny(
      staged.stagingDb,
      { db: targetDb, exists: true },
      { preview: staged.preview },
    );
    expect(outcome).toBe('merged');
    sealStagedDatabase(staged);
    targetDb.close();
    adoptStagedDatabase(deps.dbPath, staged.stagingPath, (adoptedPath) => {
      const verify = openDatabase(adoptedPath, 1000);
      try {
        runMigrations(verify, defaultMigrationsDir);
      } finally {
        verify.close();
      }
    });

    const restored = reopenRestored(deps);
    expect(
      new SqliteUserControlRepository(restored).listProjects().map((project) => project.name),
    ).toEqual(['legacy-project']);
    expect(
      new SqliteDataLifecycleRepository(restored).getPermission('NEW_CONVERSATION_CAPTURE'),
    ).toMatchObject({ state: 'revoked', generation: 1 });
  });
});

describe('applyCurrentSafetyStateOrDefaultDeny + adoptStagedDatabase', () => {  async function makeSourceBackup() {
    const sourceDir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const sourceDb = buildDatabase(sourceDir);
    const source = seedDomain(sourceDb);
    source.dataLifecycle.grantUse('NEW_CONVERSATION_CAPTURE');
    source.sourceEvidence.commitEvent({
      agentRegistrationId: source.registrationId,
      nativeSessionId: 'native-1',
      nativeTurnId: 'turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      payload: 'deleted-content-marker',
      payloadSha256: sha256('deleted-content-marker'),
      stopCycle: null,
      stopHookActive: null,
    });
    source.dataLifecycle.requestDeleteSource(source.registrationId, 'native-1');
    const backup = await createBackup(makeDeps(sourceDir, credentials), sourceDb, undefined);
    return { backup, credentials, sourceRegistrationId: source.registrationId };
  }

  it('merges current safety state: newer tombstones, permissions, sessions and settings win', async () => {
    const { backup, credentials, sourceRegistrationId } = await makeSourceBackup();

    // Current database: capture revoked again (gen 3), two deletion bumps,
    // its own installation/settings/web session.
    const currentDir = makeDir();
    const currentDb = buildDatabase(currentDir);
    const current = seedDomain(currentDb);
    current.dataLifecycle.grantUse('NEW_CONVERSATION_CAPTURE');
    current.dataLifecycle.revokeUse('NEW_CONVERSATION_CAPTURE');
    current.dataLifecycle.requestDeleteSource(current.registrationId, 'native-1');
    current.dataLifecycle.requestDeleteSource(current.registrationId, 'native-1');
    new SqliteInstallationRepository(currentDb).create(23456, 'current-installation');
    new SqliteSettingsRepository(currentDb).set('marker-key', 'current-value');
    new SqliteWebSessionRepository(currentDb, 60_000).issue();

    const deps = makeDeps(currentDir, credentials);
    const staged = await stageRestoredDatabase(deps, backup.path);
    const outcome = applyCurrentSafetyStateOrDefaultDeny(
      staged.stagingDb,
      { db: currentDb, exists: true },
      { preview: staged.preview },
    );
    expect(outcome).toBe('merged');
    sealStagedDatabase(staged);
    currentDb.close();
    adoptStagedDatabase(deps.dbPath, staged.stagingPath, () => undefined);

    const restored = reopenRestored(deps);
    const lifecycleRepo = new SqliteDataLifecycleRepository(restored);
    // Permission resurrection is impossible: current (revoked, gen 3) wins.
    expect(lifecycleRepo.getPermission('NEW_CONVERSATION_CAPTURE')).toMatchObject({
      state: 'revoked',
      generation: 3,
    });
    // The newer deletion barrier survives: generation 2 from the current db.
    expect(
      lifecycleRepo.latestTombstone(
        'source',
        sourceTargetKey(current.registrationId, 'native-1'),
      ),
    ).toMatchObject({ generation: 2 });
    expect(
      lifecycleRepo.latestTombstone(
        'source',
        sourceTargetKey(sourceRegistrationId, 'native-1'),
      ),
    ).not.toBeNull();
    // Backup content arrives, current machine state stays.
    expect(
      new SqliteUserControlRepository(restored).listProjects().map((project) => project.name),
    ).toEqual(['Alpha']);
    expect(new SqliteSettingsRepository(restored).get('marker-key')).toBe('current-value');
    expect(new SqliteInstallationRepository(restored).get()).toMatchObject({
      installationId: 'current-installation',
      controlCenterPort: 23456,
    });
    expect(restored.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_web_sessions')?.n).toBe(1);
    // The deleted content never resurrects: not even as raw bytes in the db file.
    restored.close();
    expect(readFileSync(deps.dbPath).includes('deleted-content-marker')).toBe(false);
  });

  it('replays deletions made after the backup: no content resurrection through the merge', async () => {
    // One installation, one timeline: backup taken with live content, then the
    // source is deleted in the current database.
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const db = buildDatabase(dir);
    const seeded = seedDomain(db);
    seeded.dataLifecycle.grantUse('NEW_CONVERSATION_CAPTURE');
    const commit = {
      agentRegistrationId: seeded.registrationId,
      nativeSessionId: 'native-post-backup',
      nativeTurnId: 'turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED' as const,
      payload: 'deleted-after-backup-marker',
      payloadSha256: sha256('deleted-after-backup-marker'),
      stopCycle: null,
      stopHookActive: null,
    };
    seeded.sourceEvidence.commitEvent(commit);
    // A pending inbox row plus a DRAINED (committed, link-carrying) inbox row
    // for the same session: the replay must scrub the FK link before deleting
    // the referenced revisions.
    const turn2 = seeded.sourceEvidence.commitEvent({
      ...commit,
      nativeTurnId: 'turn-2',
      payload: 'inbox-payload-marker',
      payloadSha256: sha256('inbox-payload-marker'),
    });
    const inboxRepo = new SqliteConnectorInboxRepository(db);
    const acceptedRow = inboxRepo.insertAccepted({
      identityKey: 'identity-post-backup',
      agentRegistrationId: seeded.registrationId,
      agentSessionGeneration: 1,
      projectId: seeded.projectId,
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeSessionId: 'native-post-backup',
      nativeTurnId: 'turn-3',
      stopCycle: null,
      stopHookActive: null,
      bridgeRequestId: 'bridge-post-backup',
      payloadSha256: sha256('pending-inbox-marker'),
      payload: 'pending-inbox-marker',
      permissionGeneration: 2,
      deletionGenerationObserved: 0,
    });
    const committedRow = inboxRepo.insertAccepted({
      identityKey: 'identity-post-backup-committed',
      agentRegistrationId: seeded.registrationId,
      agentSessionGeneration: 1,
      projectId: seeded.projectId,
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeSessionId: 'native-post-backup',
      nativeTurnId: 'turn-2',
      stopCycle: null,
      stopHookActive: null,
      bridgeRequestId: 'bridge-post-backup-committed',
      payloadSha256: sha256('inbox-payload-marker'),
      payload: 'inbox-payload-marker',
      permissionGeneration: 2,
      deletionGenerationObserved: 0,
    });
    inboxRepo.markCommitted(committedRow.inboxId, turn2.sourceRevisionId, turn2.sourceGeneration);
    void acceptedRow;
    db.run(
      `INSERT INTO ar_run_coordination_records
         (run_id, agent_registration_id, agent_session_generation, project_id, native_session_id,
          native_turn_id, context_permission_generation, observability, state, created_at_ms)
       VALUES ('run-post-backup', ?, 1, ?, 'native-post-backup', 'turn-1', 2, 'UNOBSERVABLE', 'OPEN', 1)`,
      seeded.registrationId,
      seeded.projectId,
    );

    const deps = makeDeps(dir, credentials);
    const backup = await createBackup(deps, db, undefined);

    // The user deletes the source AFTER the backup: content physically gone
    // from the current db, tombstone committed.
    seeded.dataLifecycle.requestDeleteSource(seeded.registrationId, 'native-post-backup');
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n,
    ).toBe(0);

    const staged = await stageRestoredDatabase(deps, backup.path);
    const outcome = applyCurrentSafetyStateOrDefaultDeny(
      staged.stagingDb,
      { db, exists: true },
      { preview: staged.preview },
    );
    expect(outcome).toBe('merged');
    sealStagedDatabase(staged);
    db.close();
    adoptStagedDatabase(deps.dbPath, staged.stagingPath, () => undefined);

    const restored = reopenRestored(deps);
    // The tombstone survived the merge...
    const lifecycleRepo = new SqliteDataLifecycleRepository(restored);
    expect(
      lifecycleRepo.latestTombstone(
        'source',
        sourceTargetKey(seeded.registrationId, 'native-post-backup'),
      ),
    ).not.toBeNull();
    // ...AND the deletion effect was replayed: no source, no content, no runs.
    expect(restored.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n).toBe(0);
    expect(restored.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n).toBe(0);
    expect(
      restored.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_run_coordination_records')?.n,
    ).toBe(0);
    const inboxRow = restored.get<{ status: string; payload: string | null }>(
      'SELECT status, payload FROM lag_connector_inbox WHERE identity_key = ?',
      'identity-post-backup',
    );
    expect(inboxRow).toMatchObject({ status: 'discarded', payload: null });
    const committedInboxRow = restored.get<{
      status: string;
      payload: string | null;
      source_revision_id: string | null;
    }>(
      'SELECT status, payload, source_revision_id FROM lag_connector_inbox WHERE identity_key = ?',
      'identity-post-backup-committed',
    );
    expect(committedInboxRow).toMatchObject({
      status: 'committed',
      payload: null,
      source_revision_id: null,
    });
    restored.close();
    // Not even as free-page bytes: the sealed staging image was compacted.
    expect(readFileSync(deps.dbPath).includes('deleted-after-backup-marker')).toBe(false);
    expect(readFileSync(deps.dbPath).includes('inbox-payload-marker')).toBe(false);
    expect(readFileSync(deps.dbPath).includes('pending-inbox-marker')).toBe(false);
  });

  it('requires explicit confirmation when the current database is unreadable, then forces default-deny', async () => {
    const { backup, credentials } = await makeSourceBackup();
    const currentDir = makeDir();
    const deps = makeDeps(currentDir, credentials);
    writeFileSync(deps.dbPath, 'NOT-A-SQLITE-DATABASE');

    const stagedFirst = await stageRestoredDatabase(deps, backup.path);
    expect(() =>
      applyCurrentSafetyStateOrDefaultDeny(
        stagedFirst.stagingDb,
        { db: null, exists: true },
        { preview: stagedFirst.preview },
      ),
    ).toThrow(RestoreMayReintroduceOldData);
    stagedFirst.stagingDb.close();
    cleanupStagedRestore(stagedFirst.stagingPath);

    const staged = await stageRestoredDatabase(deps, backup.path);
    const outcome = applyCurrentSafetyStateOrDefaultDeny(
      staged.stagingDb,
      { db: null, exists: true },
      { confirmReintroduceOldData: true, preview: staged.preview },
    );
    expect(outcome).toBe('default-deny');
    sealStagedDatabase(staged);
    adoptStagedDatabase(deps.dbPath, staged.stagingPath, () => undefined);

    const restored = reopenRestored(deps);
    // Default deny with a bumped generation: the backup's grant never applies.
    expect(
      new SqliteDataLifecycleRepository(restored).getPermission('NEW_CONVERSATION_CAPTURE'),
    ).toMatchObject({ state: 'revoked', generation: 3 });
    expect(
      new SqliteUserControlRepository(restored).listProjects().map((project) => project.name),
    ).toEqual(['Alpha']);
  });

  it('carries the preview into the confirmation error', async () => {
    const { backup, credentials } = await makeSourceBackup();
    const currentDir = makeDir();
    writeFileSync(join(currentDir, 'sapilume.db'), 'CORRUPT');
    const staged = await stageRestoredDatabase(makeDeps(currentDir, credentials), backup.path);
    const error = (() => {
      try {
        applyCurrentSafetyStateOrDefaultDeny(
          staged.stagingDb,
          { db: null, exists: true },
          { preview: staged.preview },
        );
        return null;
      } catch (failure) {
        return failure;
      }
    })();
    staged.stagingDb.close();
    cleanupStagedRestore(staged.stagingPath);
    expect(error).toBeInstanceOf(RestoreMayReintroduceOldData);
    const preview = (error as RestoreMayReintroduceOldData).backup;
    expect(preview.inventory.projects).toBe(1);
    expect(preview.createdAtMs).toBeGreaterThan(0);
    expect(preview.installationId).toBe('installation-test');
  });

  it('restores into a fresh install without confirmation, still default-deny', async () => {
    const { backup, credentials } = await makeSourceBackup();
    const currentDir = makeDir();
    const deps = makeDeps(currentDir, credentials);
    const staged = await stageRestoredDatabase(deps, backup.path);
    const outcome = applyCurrentSafetyStateOrDefaultDeny(
      staged.stagingDb,
      { db: null, exists: false },
      { preview: staged.preview },
    );
    expect(outcome).toBe('default-deny');
    sealStagedDatabase(staged);
    adoptStagedDatabase(deps.dbPath, staged.stagingPath, () => undefined);
    const restored = reopenRestored(deps);
    expect(
      new SqliteDataLifecycleRepository(restored).getPermission('NEW_CONVERSATION_CAPTURE'),
    ).toMatchObject({ state: 'revoked', generation: 3 });
  });
});

describe('adoptStagedDatabase', () => {
  it('leaves the current file intact when the staged rename fails', () => {
    const dir = makeDir();
    const dbPath = join(dir, 'sapilume.db');
    writeFileSync(dbPath, 'current-bytes');
    expect(() =>
      adoptStagedDatabase(dbPath, join(dir, 'missing-staging.db'), () => undefined),
    ).toThrow();
    expect(readFileSync(dbPath, 'utf8')).toBe('current-bytes');
    expect(existsSync(`${dbPath}.pre-restore`)).toBe(false);
  });

  it('restores the previous file when adoption fails after the switch', () => {
    const dir = makeDir();
    const dbPath = join(dir, 'sapilume.db');
    writeFileSync(dbPath, 'healthy-current');
    const staging = join(dir, 'staging.db');
    writeFileSync(staging, 'broken-new');
    expect(() =>
      adoptStagedDatabase(dbPath, staging, () => {
        throw new Error('migration exploded');
      }),
    ).toThrow('migration exploded');
    expect(readFileSync(dbPath, 'utf8')).toBe('healthy-current');
    expect(existsSync(`${dbPath}.pre-restore`)).toBe(false);
  });

  it('keeps only the latest pre-restore copy', () => {
    const dir = makeDir();
    const dbPath = join(dir, 'sapilume.db');
    writeFileSync(dbPath, 'generation-1');
    const staging1 = join(dir, 'staging-1.db');
    writeFileSync(staging1, 'generation-2');
    adoptStagedDatabase(dbPath, staging1, () => undefined);
    expect(readFileSync(dbPath, 'utf8')).toBe('generation-2');
    expect(readFileSync(`${dbPath}.pre-restore`, 'utf8')).toBe('generation-1');

    const staging2 = join(dir, 'staging-2.db');
    writeFileSync(staging2, 'generation-3');
    adoptStagedDatabase(dbPath, staging2, () => undefined);
    expect(readFileSync(dbPath, 'utf8')).toBe('generation-3');
    expect(readFileSync(`${dbPath}.pre-restore`, 'utf8')).toBe('generation-2');
  });

  it('works when no current database exists (fresh install)', () => {
    const dir = makeDir();
    const dbPath = join(dir, 'sapilume.db');
    const staging = join(dir, 'staging.db');
    writeFileSync(staging, 'restored');
    adoptStagedDatabase(dbPath, staging, () => undefined);
    expect(readFileSync(dbPath, 'utf8')).toBe('restored');
    expect(existsSync(`${dbPath}.pre-restore`)).toBe(false);
  });

  it('recovers an interrupted switch at boot instead of starting empty', () => {
    const dir = makeDir();
    const dbPath = join(dir, 'sapilume.db');
    // Crash window: current moved aside, staged never landed.
    writeFileSync(`${dbPath}.pre-restore`, 'the-real-data');
    recoverInterruptedSwitch(dbPath);
    expect(readFileSync(dbPath, 'utf8')).toBe('the-real-data');
    expect(existsSync(`${dbPath}.pre-restore`)).toBe(false);
    // A healthy database is never disturbed.
    recoverInterruptedSwitch(dbPath);
    expect(readFileSync(dbPath, 'utf8')).toBe('the-real-data');
  });

  it('sweeps crash-orphaned scratch files but never real databases or backups', () => {
    const dir = makeDir();
    writeFileSync(join(dir, 'sapilume.db.restore-staging-deadbeef'), 'staged');
    writeFileSync(join(dir, 'sapilume.db.restore-staging-deadbeef-wal'), 'wal');
    writeFileSync(join(dir, '.backup-snapshot-deadbeef.db'), 'snapshot');
    writeFileSync(join(dir, 'sapilume.db'), 'live');
    writeFileSync(join(dir, 'sapilume.db.pre-restore'), 'kept');
    sweepBackupScratchFiles(dir);
    expect(readdirSync(dir).sort()).toEqual(['sapilume.db', 'sapilume.db.pre-restore']);
  });
});
