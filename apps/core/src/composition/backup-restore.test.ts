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
import { SqliteConnectorTurnRepository } from '../adapters/sqlite/connector-turn-repository.js';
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
import type { DataUseKind } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { ConversationIdentity } from '../modules/connector-turn/connector-turn-contract.js';
import { sourceTargetKey } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { ConnectorTurns } from '../modules/connector-turn/connector-turn.js';
import { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import { SourceIngestion } from '../application/source-ingestion.js';
import { DeterministicContextPort } from '../test-support/deterministic-context.js';
import { ConnectorCaptureLifecycle } from '../gateway/local-agent-gateway/connector-capture-lifecycle.js';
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
  adoptStagedDatabaseAsync,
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

function grantOverviewOf(db: SqliteDatabase, useKind: DataUseKind) {
  const overview = new DataLifecycle(new SqliteDataLifecycleRepository(db))
    .listUseOverviews()
    .find((entry) => entry.useKind === useKind);
  if (overview === undefined) {
    throw new Error(`missing use kind ${useKind}`);
  }
  return overview;
}


function revokeEveryGrantOfKind(lifecycle: DataLifecycle, useKind: DataUseKind): void {
  for (const grant of lifecycle
    .listUseOverviews()
    .find((overview) => overview.useKind === useKind)?.grants ?? []) {
    if (grant.state === 'active') {
      lifecycle.revokeGrant(grant.permissionId);
    }
  }
}


const tempDirs: string[] = [];
const openDbs: SqliteDatabase[] = [];
const TEST_DELETION_RETRY_POLICY = { maxAttempts: 5, delayMs: () => 1 } as const;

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
  db: SqliteDatabase;
  userControl: UserControl;
  dataLifecycle: DataLifecycle;
  sourceEvidence: SourceEvidence;
  registrationId: string;
  projectId: string;
  connectorInstallationId: string;
  turns: ConnectorTurns;
}

function seedDomain(db: SqliteDatabase): Seeded {
  const userControl = new UserControl(new SqliteUserControlRepository(db));
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
  const sourceEvidence = new SourceEvidence(
    new SqliteSourceEvidenceRepository(db),
    dataLifecycle,
  );
  const connectorInstallationId = 'codex-installation-test';
  const turns = new ConnectorTurns(new SqliteConnectorTurnRepository(db));
  // Mirror the production participant order (inbox → runtime → turn → evidence).
  const inbox = new SqliteConnectorInboxRepository(db);
  const arRepository = new SqliteAgentRuntimeRepository(db);
  dataLifecycle.attachLifecycle({
    participants: [
      new ConnectorCaptureLifecycle(inbox, turns),
      new AgentRuntime(arRepository, new DeterministicContextPort(), 1500),
      sourceEvidence,
    ],
    sourceResolution: sourceEvidence,
    retryPolicy: TEST_DELETION_RETRY_POLICY,
    claimLeaseMs: 30_000,
  });
  const projectId = userControl.createProject('Alpha').projectId;
  const registrationId = userControl.registerAgent('codex', 'enabled').agentRegistrationId;
  return {
    db,
    userControl,
    dataLifecycle,
    sourceEvidence,
    registrationId,
    projectId,
    connectorInstallationId,
    turns,
  };
}

function sha256(payload: string): string {
  return `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
}

function connectorEventIdentity(
  seeded: Seeded,
  nativeSessionId: string,
  nativeTurnId: string,
  eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED' =
    'USER_PROMPT_SUBMITTED',
  bridgeRequestId?: string,
): string {
  return [
    'codex',
    seeded.connectorInstallationId,
    nativeSessionId,
    nativeTurnId,
    eventKind,
    ...(eventKind === 'ASSISTANT_STOP_OBSERVED' ? [bridgeRequestId as string] : []),
  ].join('\u0000');
}

function sourceScope(seeded: Seeded, nativeSessionId: string) {
  return {
    agentRegistrationId: seeded.registrationId,
    connectorInstallationId: seeded.connectorInstallationId,
    nativeSessionId,
    projectId: seeded.projectId,
  };
}

function sourceIdentity(seeded: Seeded, nativeSessionId: string, nativeTurnId = 'turn-1') {
  const turn = seeded.turns.find({
    agentRegistrationId: seeded.registrationId,
    connectorInstallationId: seeded.connectorInstallationId,
    nativeSessionId,
    nativeTurnId,
  });
  if (turn === null) {
    throw new Error('seed turn is missing');
  }
  return {
    ...sourceScope(seeded, nativeSessionId),
    turnId: turn.turnId,
    nativeTurnId,
  };
}

/** Resolves a conversation identity to its canonical source_id. */
function seedSourceId(seeded: Seeded, identity: ConversationIdentity): string {
  const source = new SqliteSourceEvidenceRepository(seeded.db).findConversationSource(
    sourceTargetKey(identity),
  );
  if (source === null) {
    throw new Error('seed source is missing');
  }
  return source.sourceId;
}

/** Deletes by canonical source_id, resolving the conversation identity first. */
function deleteSeedSource(seeded: Seeded, identity: ConversationIdentity): void {
  seeded.dataLifecycle.requestDeleteSource(seedSourceId(seeded, identity));
}

function reconcileDepsFor(
  dataDir: string,
  credentials: InMemorySecureCredentialStore,
): {
  requestedDataDir: string;
  installationId: string | null;
  credentials: InMemorySecureCredentialStore;
} {
  return { requestedDataDir: dataDir, installationId: null, credentials };
}

function beginSeedTurn(seeded: Seeded, nativeSessionId: string, nativeTurnId: string) {
  return seeded.turns.begin({
    ...sourceScope(seeded, nativeSessionId),
    nativeTurnId,
    agentSessionGeneration: 1,
    projectResolution: 'AUTHORIZED_DEFAULT',
    capturePermissionGeneration: 2,
    contextPermissionGeneration: null,
    deletionGenerationObserved: 0,
  });
}

function commitSeedEvent(
  seeded: Seeded,
  input: {
    nativeSessionId: string;
    nativeTurnId: string;
    payload: string;
  },
) {
  const turn = beginSeedTurn(seeded, input.nativeSessionId, input.nativeTurnId);
  const acceptanceSeq =
    (seeded.db.get<{ n: number }>(
      'SELECT COALESCE(MAX(acceptance_seq), 0) + 1 AS n FROM se_source_revisions',
    )?.n ?? 1);
  return seeded.sourceEvidence.captureConversation({
    ...sourceScope(seeded, input.nativeSessionId),
    turnId: turn.turnId,
    eventIdentityKey: connectorEventIdentity(
      seeded,
      input.nativeSessionId,
      input.nativeTurnId,
    ),
    acceptanceSeq,
    agentSessionGeneration: 1,
    nativeTurnId: input.nativeTurnId,
    eventKind: 'USER_PROMPT_SUBMITTED',
    payload: input.payload,
    payloadSha256: sha256(input.payload),
    stopCycle: null,
    stopHookActive: null,
    permissionGeneration: 2,
    deletionGenerationObserved: turn.deletionGenerationObserved,
    occurredAtMs: null,
    capturedAtMs: 1,
    receivedAtMs: 1,
  });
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
    seeded.dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: seeded.userControl.getState().userId });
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
    const turn = beginSeedTurn(seeded, 'native-1', 'turn-1');
    inbox.insertAccepted({
      identityKey: connectorEventIdentity(seeded, 'native-1', 'turn-1'),
      turnId: turn.turnId,
      agentRegistrationId: seeded.registrationId,
      connectorInstallationId: seeded.connectorInstallationId,
      agentSessionGeneration: 1,
      projectId: seeded.projectId,
      projectResolution: 'AUTHORIZED_DEFAULT',
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeSessionId: 'native-1',
      nativeTurnId: 'turn-1',
      stopCycle: null,
      stopHookActive: null,
      bridgeRequestId: 'bridge-1',
      payloadSha256: sha256('pending-payload-marker'),
      payload: 'pending-payload-marker',
      permissionGeneration: 2,
      deletionGenerationObserved: 0,
      occurredAtMs: null,
      capturedAtMs: 1,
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
    expect(
      stagedInbox.findByIdentityKey(
        connectorEventIdentity(seeded, 'native-1', 'turn-1'),
      ),
    ).toMatchObject({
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

  it('does not publish a backup whose SourceEvidence content is not restorable', async () => {
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const db = buildDatabase(dir);
    const seeded = seedDomain(db);
    commitSeedEvent(seeded, {
      nativeSessionId: 'native-corrupt',
      nativeTurnId: 'turn-corrupt',
      payload: 'original payload',
    });
    db.run("UPDATE se_content_objects SET payload = 'corrupt payload'");
    const destination = join(makeDir(), 'must-not-exist.sapbk');

    await expect(
      createBackup(makeDeps(dir, credentials), db, destination),
    ).rejects.toThrow('SourceEvidence content digest mismatch');
    expect(existsSync(destination)).toBe(false);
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

  it('does not overwrite a destination created while the snapshot is running', async () => {
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const db = buildDatabase(dir);
    const destinationDir = makeDir();
    const destination = join(destinationDir, 'raced.sapbk');
    const backup = db.backup.bind(db);
    db.backup = async (snapshotPath: string) => {
      await backup(snapshotPath);
      writeFileSync(destination, 'created-by-another-owner');
    };

    await expect(
      createBackup(makeDeps(dir, credentials), db, destination),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(destination, 'utf8')).toBe('created-by-another-owner');
    expect(readdirSync(destinationDir)).toEqual(['raced.sapbk']);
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
          dataUseGrants: null,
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

  it('rejects authenticated manifest inventory that disagrees with the database', async () => {
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const db = buildDatabase(dir);
    seedDomain(db);
    const backup = await createBackup(makeDeps(dir, credentials), db, undefined);
    const key = await ensureBackupKey(credentials);
    const decoded = decodeBackupArchive(key, readFileSync(backup.path), 999);
    const forgedPath = join(makeDir(), 'forged-inventory.sapbk');
    writeFileSync(
      forgedPath,
      encodeBackupArchive(
        key,
        {
          ...decoded.manifest,
          inventory: {
            ...decoded.manifest.inventory,
            projects: decoded.manifest.inventory.projects + 1,
          },
        },
        decoded.databaseBytes,
      ),
    );

    await expect(stageRestoredDatabase(makeDeps(dir, credentials), forgedPath)).rejects.toMatchObject(
      { code: 'BACKUP_ARCHIVE_INVALID' },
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
          dataUseGrants: null,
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
      reconcileDepsFor(targetDir, credentials),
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
    const migratedCapture = grantOverviewOf(restored, 'NEW_CONVERSATION_CAPTURE');
    expect(migratedCapture.generation).toBe(1);
    expect(migratedCapture.grants).toEqual([]);
  });

  it('migrates and replays a pre-ConnectorTurn Tombstone without resurrecting legacy content', async () => {
    const oldMigrations = makeDir();
    for (const file of readdirSync(defaultMigrationsDir)) {
      const version = Number(file.slice(0, 4));
      if (version <= 10) {
        copyFileSync(join(defaultMigrationsDir, file), join(oldMigrations, file));
      }
    }
    const sourceDir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const sourceDb = buildDatabase(sourceDir, oldMigrations);
    sourceDb.run(
      `INSERT INTO app_installations
         (installation_id, control_center_port, created_at_ms)
       VALUES ('installation-legacy', 12345, 1)`,
    );
    sourceDb.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-legacy', 'Legacy', 1, 1)`,
    );
    sourceDb.run(
      `INSERT INTO uc_agent_registrations
         (agent_registration_id, agent_type, default_project_id, created_at_ms, updated_at_ms)
       VALUES ('registration-legacy', 'codex', 'project-legacy', 1, 1)`,
    );
    sourceDb.run(
      `INSERT INTO uc_agent_connection_preferences
         (agent_registration_id, preference, updated_at_ms)
       VALUES ('registration-legacy', 'enabled', 1)`,
    );
    sourceDb.run(
      `INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms)
       VALUES ('content-legacy', ?, 'legacy-deleted-marker', 1)`,
      sha256('legacy-deleted-marker'),
    );
    sourceDb.run(
      `INSERT INTO se_sources
         (source_id, agent_registration_id, native_session_id, source_generation, created_at_ms)
       VALUES ('source-legacy', 'registration-legacy', 'session-legacy', 1, 1)`,
    );
    sourceDb.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, revision_seq, event_kind, role,
          native_turn_id, stop_cycle, stop_hook_active, content_id, committed_at_ms)
       VALUES ('revision-legacy', 'source-legacy', 1, 'USER_PROMPT_SUBMITTED',
               'user', 'turn-legacy', NULL, NULL, 'content-legacy', 1)`,
    );
    sourceDb.run(
      `INSERT INTO lag_connector_inbox
         (inbox_id, identity_key, agent_registration_id, agent_session_generation,
          project_id, event_kind, native_session_id, native_turn_id, stop_cycle,
          stop_hook_active, bridge_request_id, payload_sha256, payload, status,
          source_revision_id, source_generation, permission_generation,
          deletion_generation_observed, received_at_ms, processed_at_ms,
          retry_count, next_retry_at_ms)
       VALUES ('inbox-legacy', 'identity-legacy', 'registration-legacy', 1,
               'project-legacy', 'USER_PROMPT_SUBMITTED', 'session-legacy',
               'turn-legacy', NULL, NULL, 'bridge-legacy', ?,
               'legacy-terminal-payload',
               'committed', 'revision-legacy', 1, 2, 0, 1, 1, 0, NULL)`,
      sha256('legacy-deleted-marker'),
    );
    sourceDb.run(
      `INSERT INTO ar_run_coordination_records
         (run_id, agent_registration_id, agent_session_generation, project_id,
          native_session_id, native_turn_id, context_permission_generation,
          observability, state, created_at_ms)
       VALUES ('run-legacy', 'registration-legacy', 1, 'project-legacy',
               'session-legacy', 'turn-legacy', 2, 'OBSERVABLE', 'OPEN', 1)`,
    );
    const legacyTargetKey = 'registration-legacy\u0000session-legacy';
    sourceDb.run(
      `INSERT INTO dl_deletion_generations
         (target_type, target_key, generation, updated_at_ms)
       VALUES ('source', ?, 1, 1)`,
      legacyTargetKey,
    );
    sourceDb.run(
      `INSERT INTO dl_deletion_tombstones
         (tombstone_id, target_type, target_key, generation, source_generation, created_at_ms)
       VALUES ('tombstone-legacy', 'source', ?, 1, 1, 1)`,
      legacyTargetKey,
    );
    sourceDb.close();

    const key = await ensureBackupKey(credentials);
    const archivePath = join(makeDir(), 'legacy-tombstone.sapbk');
    writeFileSync(
      archivePath,
      encodeBackupArchive(
        key,
        {
          formatVersion: 1,
          createdAtMs: Date.now(),
          installationId: 'installation-legacy',
          maxMigrationVersion: 10,
          inventory: {
            projects: 1,
            sources: 1,
            sourceRevisions: 1,
            pendingInboxEvents: 0,
            deletionTombstones: 1,
            dataUseGrants: null,
          },
        },
        readFileSync(join(sourceDir, 'sapilume.db')),
      ),
    );

    const targetDir = makeDir();
    const targetDb = buildDatabase(targetDir);
    const staged = await stageRestoredDatabase(makeDeps(targetDir, credentials), archivePath);
    expect(
      staged.stagingDb.get<{ payload: string | null }>(
        "SELECT payload FROM lag_connector_inbox WHERE inbox_id = 'inbox-legacy'",
      ),
    ).toEqual({ payload: null });
    expect(
      applyCurrentSafetyStateOrDefaultDeny(
        staged.stagingDb,
        { db: targetDb, exists: true },
        { preview: staged.preview },
        reconcileDepsFor(targetDir, credentials),
      ),
    ).toBe('merged');

    expect(staged.stagingDb.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n).toBe(0);
    expect(
      staged.stagingDb.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n,
    ).toBe(0);
    expect(
      staged.stagingDb.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM ar_run_coordination_records',
      )?.n,
    ).toBe(0);
    expect(
      staged.stagingDb.get<{ source_revision_id: string | null }>(
        "SELECT source_revision_id FROM lag_connector_inbox WHERE inbox_id = 'inbox-legacy'",
      ),
    ).toEqual({ source_revision_id: null });
    expect(
      new SqliteDataLifecycleRepository(staged.stagingDb).latestTombstone(
        'source',
        legacyTargetKey,
      ),
    ).not.toBeNull();
    staged.stagingDb.close();
    cleanupStagedRestore(staged.stagingPath);
  });
});

describe('applyCurrentSafetyStateOrDefaultDeny + adoptStagedDatabase', () => {  async function makeSourceBackup() {
    const sourceDir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const sourceDb = buildDatabase(sourceDir);
    const source = seedDomain(sourceDb);
    source.dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: source.userControl.getState().userId });
    commitSeedEvent(source, {
      nativeSessionId: 'native-1',
      nativeTurnId: 'turn-1',
      payload: 'deleted-content-marker',
    });
    const deletedIdentity = sourceIdentity(source, 'native-1');
    deleteSeedSource(source, deletedIdentity);
    const backup = await createBackup(makeDeps(sourceDir, credentials), sourceDb, undefined);
    return { backup, credentials, sourceIdentity: deletedIdentity };
  }

  it('replays a post-backup manual-file deletion without violating its import-grant foreign key', async () => {
    const dir = makeDir();
    const credentials = new InMemorySecureCredentialStore();
    const db = buildDatabase(dir);
    const seeded = seedDomain(db);
    const userId = seeded.userControl.getState().userId;
    const ingestion = new SourceIngestion(seeded.sourceEvidence, {
      dataLifecycle: seeded.dataLifecycle,
      transact: <T>(operation: () => T): T => db.transaction(operation),
      enqueueDistillation: () => {
        throw new Error('IMPORT_ONLY must not enqueue distillation');
      },
    });
    const imported = ingestion.importManualFile({
      importRequestId: 'manual-import-before-backup',
      projectId: seeded.projectId,
      userId,
      mode: 'IMPORT_ONLY',
      fileName: 'restore.md',
      declaredContentType: 'text/markdown',
      bytes: Buffer.from('manual source deleted after backup', 'utf8'),
      maxSizeBytes: 1024,
    });
    const backup = await createBackup(makeDeps(dir, credentials), db, undefined);

    expect(seeded.dataLifecycle.requestDeleteSource(imported.sourceId)).toMatchObject({
      completed: true,
    });
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_import_operations')?.n,
    ).toBe(0);

    const staged = await stageRestoredDatabase(makeDeps(dir, credentials), backup.path);
    const outcome = applyCurrentSafetyStateOrDefaultDeny(
      staged.stagingDb,
      { db, exists: true },
      { preview: staged.preview },
      reconcileDepsFor(dir, credentials),
    );
    expect(outcome).toBe('merged');
    expect(staged.stagingDb.pragmaValue('defer_foreign_keys')).toBe(0);
    expect(staged.stagingDb.all<Record<string, unknown>>('PRAGMA foreign_key_check')).toEqual([]);
    expect(
      staged.stagingDb.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM se_sources WHERE source_id = ?',
        imported.sourceId,
      )?.n,
    ).toBe(0);
    expect(
      staged.stagingDb.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM se_import_operations')?.n,
    ).toBe(0);
    staged.stagingDb.close();
    cleanupStagedRestore(staged.stagingPath);
  });

  it('merges current safety state: newer tombstones, permissions, sessions and settings win', async () => {
    const { backup, credentials, sourceIdentity: backupSourceIdentity } = await makeSourceBackup();

    // Current database: capture revoked again (gen 3), one source deletion,
    // its own installation/settings/web session.
    const currentDir = makeDir();
    const currentDb = buildDatabase(currentDir);
    const current = seedDomain(currentDb);
    current.dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: current.userControl.getState().userId });
    revokeEveryGrantOfKind(current.dataLifecycle, 'NEW_CONVERSATION_CAPTURE');
    commitSeedEvent(current, {
      nativeSessionId: 'native-current',
      nativeTurnId: 'turn-current',
      payload: 'current-deleted-marker',
    });
    const currentSourceIdentity = sourceIdentity(current, 'native-current', 'turn-current');
    deleteSeedSource(current, currentSourceIdentity);
    new SqliteInstallationRepository(currentDb).create(23456, 'current-installation');
    new SqliteSettingsRepository(currentDb).set('marker-key', 'current-value');
    new SqliteWebSessionRepository(currentDb, 60_000).issue();
    currentDb.run(
      `INSERT INTO app_activity_log
         (entry_id, kind, object_type, object_id, summary, created_at_ms)
       VALUES ('current-activity', 'CONNECTOR_GAP', 'connector', 'codex', 'current gap', 20)`,
    );
    currentDb.run(
      `INSERT INTO app_needs_attention
         (issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms)
       VALUES ('current-issue', 'CONNECTOR_GAP', 'codex', 'dismissed', 'current decision', 20, 21)`,
    );
    currentDb.run(
      `INSERT INTO app_gap_marker_projection_receipts (marker_id, projected_at_ms)
       VALUES ('current-marker', 20)`,
    );

    const deps = makeDeps(currentDir, credentials);
    const staged = await stageRestoredDatabase(deps, backup.path);
    const collidingCurrentTombstone = currentDb.get<{ tombstone_id: string }>(
      `SELECT tombstone_id FROM dl_deletion_tombstones
       WHERE target_type = 'source' AND target_key = ?`,
      sourceTargetKey(currentSourceIdentity),
    );
    staged.stagingDb.run(
      `UPDATE dl_deletion_tombstones SET tombstone_id = ?
       WHERE target_type = 'source' AND target_key = ?`,
      collidingCurrentTombstone?.tombstone_id as string,
      sourceTargetKey(backupSourceIdentity),
    );
    staged.stagingDb.run(
      `INSERT INTO app_activity_log
         (entry_id, kind, object_type, object_id, summary, created_at_ms)
       VALUES ('current-activity', 'BACKUP_CREATED', 'backup', 'old', 'backup collision activity', 10)`,
    );
    staged.stagingDb.run(
      `INSERT INTO app_needs_attention
         (issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms)
       VALUES ('backup-issue', 'CONNECTOR_GAP', 'codex', 'open', 'old gap', 10, 10)`,
    );
    staged.stagingDb.run(
      `INSERT INTO app_gap_marker_projection_receipts (marker_id, projected_at_ms)
       VALUES ('backup-marker', 10)`,
    );
    const outcome = applyCurrentSafetyStateOrDefaultDeny(
      staged.stagingDb,
      { db: currentDb, exists: true },
      { preview: staged.preview },
      reconcileDepsFor(currentDir, credentials),
    );
    expect(outcome).toBe('merged');
    sealStagedDatabase(staged);
    currentDb.close();
    adoptStagedDatabase(deps.dbPath, staged.stagingPath, () => undefined);

    const restored = reopenRestored(deps);
    const lifecycleRepo = new SqliteDataLifecycleRepository(restored);
    const mergedCapture = grantOverviewOf(restored, 'NEW_CONVERSATION_CAPTURE');
    // Permission resurrection is impossible: current (revoked, gen 3) wins.
    expect(mergedCapture.generation).toBe(3);
    expect(mergedCapture.grants).toHaveLength(1);
    expect(mergedCapture.grants[0]).toMatchObject({ state: 'revoked', generation: 3 });
    // The cache cannot retain either timeline's browser projection across a
    // restore: max(current, backup) then one conservative restore bump.
    expect(lifecycleRepo.displayCacheVersion()).toEqual({
      permissionGeneration: 4,
      deletionGeneration: 3,
    });
    // The newer deletion barrier survives: generation 2 from the current db.
    expect(
      lifecycleRepo.latestTombstone(
        'source',
        sourceTargetKey(currentSourceIdentity),
      ),
    ).toMatchObject({ generation: 1 });
    expect(
      lifecycleRepo.latestTombstone(
        'source',
        sourceTargetKey(backupSourceIdentity),
      ),
    ).not.toBeNull();
    expect(
      restored.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')?.n,
    ).toBe(2);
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
    // A restore cannot erase the only surviving projection of a post-backup
    // connector gap. Current decisions win; history and receipts are unioned.
    expect(
      restored.all<{ summary: string }>(
        "SELECT summary FROM app_activity_log WHERE summary IN ('backup collision activity', 'current gap') ORDER BY summary",
      ),
    ).toEqual([{ summary: 'backup collision activity' }, { summary: 'current gap' }]);
    expect(
      restored.get<{ issue_id: string; state: string; detail: string }>(
        "SELECT issue_id, state, detail FROM app_needs_attention WHERE code = 'CONNECTOR_GAP' AND object_key = 'codex'",
      ),
    ).toEqual({ issue_id: 'current-issue', state: 'dismissed', detail: 'current decision' });
    expect(
      restored.all<{ marker_id: string }>(
        'SELECT marker_id FROM app_gap_marker_projection_receipts ORDER BY marker_id',
      ),
    ).toEqual([{ marker_id: 'backup-marker' }, { marker_id: 'current-marker' }]);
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
    seeded.dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: seeded.userControl.getState().userId });
    const commit = {
      nativeSessionId: 'native-post-backup',
      nativeTurnId: 'turn-1',
      payload: 'deleted-after-backup-marker',
    };
    // A pending inbox row plus a DRAINED (committed, link-carrying) inbox row
    // across three turns in one native session. Deleting turn 1 must scrub its
    // FK link before deleting the referenced revision, while turns 2 and 3
    // remain intact.
    const inboxRepo = new SqliteConnectorInboxRepository(db);
    const turn1Record = beginSeedTurn(seeded, 'native-post-backup', 'turn-1');
    const committedRow = inboxRepo.insertAccepted({
      identityKey: connectorEventIdentity(
        seeded,
        'native-post-backup',
        'turn-1',
      ),
      turnId: turn1Record.turnId,
      agentRegistrationId: seeded.registrationId,
      connectorInstallationId: seeded.connectorInstallationId,
      agentSessionGeneration: 1,
      projectId: seeded.projectId,
      projectResolution: 'AUTHORIZED_DEFAULT',
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeSessionId: 'native-post-backup',
      nativeTurnId: 'turn-1',
      stopCycle: null,
      stopHookActive: null,
      bridgeRequestId: 'bridge-post-backup-committed',
      payloadSha256: sha256(commit.payload),
      payload: commit.payload,
      permissionGeneration: 2,
      deletionGenerationObserved: turn1Record.deletionGenerationObserved,
      occurredAtMs: null,
      capturedAtMs: 1,
    });
    const turn1 = seeded.sourceEvidence.captureConversation({
      ...sourceScope(seeded, 'native-post-backup'),
      turnId: turn1Record.turnId,
      eventIdentityKey: committedRow.identityKey,
      acceptanceSeq: committedRow.acceptanceSeq,
      agentSessionGeneration: committedRow.agentSessionGeneration,
      nativeTurnId: committedRow.nativeTurnId,
      eventKind: committedRow.eventKind,
      payload: committedRow.payload as string,
      payloadSha256: committedRow.payloadSha256,
      stopCycle: committedRow.stopCycle,
      stopHookActive: committedRow.stopHookActive,
      permissionGeneration: committedRow.permissionGeneration,
      deletionGenerationObserved: committedRow.deletionGenerationObserved,
      occurredAtMs: committedRow.occurredAtMs,
      capturedAtMs: committedRow.capturedAtMs,
      receivedAtMs: committedRow.receivedAtMs,
    });
    const deletedSourceId = seedSourceId(
      seeded,
      sourceIdentity(seeded, 'native-post-backup'),
    );
    // Seed one canonical Cognition and every visible Support owner from the
    // backup timeline. The safety merge must drive the same SOURCE_ID graph
    // that a live deletion uses: Context invalidates its frozen pack, FTS and
    // all three display projections disappear, then Cognition retracts the
    // canonical head before SourceEvidence erases the physical source.
    const backedUpCognitionId = 'cognition-post-backup';
    const backedUpRevisionId = 'revision-post-backup';
    const backedUpOperationId = 'operation-post-backup';
    const backedUpContextCreatedAt = Date.now();
    db.run(
      `INSERT INTO cg_triggers
         (trigger_id, kind, source_revision_id, target_span_refs_json,
          context_span_refs_json, observed_deletion_generation, processor_version,
          priority, created_at_ms)
       VALUES ('trigger-post-backup', 'EXPLICIT_COMMAND', ?, '[]', '[]', 0, 'test', 0, 1)`,
      turn1.sourceRevisionId,
    );
    db.run(
      `INSERT INTO cg_operations
         (operation_id, trigger_id, state, input_digest, permission_snapshot_json,
          interpretation_rounds, retry_count, next_run_at_ms, waiting_deadline_ms,
          last_error_code, claim_token, claimed_at_ms, lease_until_ms,
          result_revision_id, failure_code, created_at_ms, updated_at_ms, terminal_at_ms)
       VALUES (?, 'trigger-post-backup', 'completed', 'sha256:post-backup', NULL,
               0, 0, NULL, NULL, NULL, NULL, NULL, NULL, ?, NULL, 1, 1, 1)`,
      backedUpOperationId,
      backedUpRevisionId,
    );
    db.run(
      `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
       VALUES (?, ?, 'ACTIVE', 1)`,
      backedUpCognitionId,
      backedUpRevisionId,
    );
    db.run(
      `INSERT INTO cg_revisions
         (cognitive_revision_id, cognition_id, revision_no, statement, type,
          effective_scope, scope_project_id, scope_agent_registration_id,
          allowed_influence_json, temporal_validity, uncertainty, assertion,
          created_by_operation_id, created_at_ms)
       VALUES (?, ?, 1, 'Backup cognition backed only by deleted source.', 'UserPreference',
               'PROJECT', ?, NULL, '["RETRIEVAL"]', 'STANDING', 'LOW',
               'AUTO_DERIVED', ?, 1)`,
      backedUpRevisionId,
      backedUpCognitionId,
      seeded.projectId,
      backedUpOperationId,
    );
    db.run(
      `INSERT INTO cg_revision_evidence
         (cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal)
       VALUES (?, ?, ?, 'BASIS', 0)`,
      backedUpRevisionId,
      turn1.evidenceSpanId,
      turn1.sourceRevisionId,
    );
    db.run(
      `INSERT INTO app_source_library_rows
         (source_id, project_id, source_kind, latest_revision_id, latest_revision_seq,
          latest_revision_kind, received_at_ms, source_generation, evidence_span_count,
          referenced_operation_count, coverage_state, row_updated_at_ms)
       VALUES (?, ?, 'AGENT_CONVERSATION', ?, 1, 'USER_PROMPT_SUBMITTED', 1, 1, 1, 1,
               'PROCESSED', 1)`,
      deletedSourceId,
      seeded.projectId,
      turn1.sourceRevisionId,
    );
    db.run(
      `INSERT INTO app_cognition_workshop_rows
         (operation_id, project_id, state, final_result, detail_code, result_revision_id,
          created_at_ms, updated_at_ms, row_updated_at_ms)
       VALUES (?, ?, 'completed', 'SAVED', NULL, ?, 1, 1, 1)`,
      backedUpOperationId,
      seeded.projectId,
      backedUpRevisionId,
    );
    db.run(
      `INSERT INTO app_cognition_fts
         (statement, revision_id, cognition_id, type, effective_scope,
          scope_project_id, scope_agent_registration_id)
       VALUES ('Backup cognition backed only by deleted source.', ?, ?, 'UserPreference',
               'PROJECT', ?, NULL)`,
      backedUpRevisionId,
      backedUpCognitionId,
      seeded.projectId,
    );
    db.run(
      `INSERT INTO app_cognition_hive_layout_meta (project_id, layout_version, updated_at_ms)
       VALUES (?, 1, 1)`,
      seeded.projectId,
    );
    db.run(
      `INSERT INTO app_cognition_hive_cells
         (project_id, cognition_id, cognitive_revision_id, origin_project_id,
          title, cognition_type, effective_scope, axial_q, axial_r, tile_q, tile_r,
          layout_version, row_updated_at_ms)
       VALUES (?, ?, ?, ?, 'Backup cognition backed only by deleted source.',
               'UserPreference', 'PROJECT', 0, 0, 0, 0, 1, 1)`,
      seeded.projectId,
      backedUpCognitionId,
      backedUpRevisionId,
      seeded.projectId,
    );
    db.run(
      `INSERT INTO ct_context_packs
         (pack_id, pack_identity, request_identity, run_id, project_id,
          agent_registration_id, connector_installation_id, agent_session_generation,
          native_session_id, native_turn_id, context_permission_generation,
          deletion_generation_observed, cognition_watermark, renderer_version,
          rendered_content, truncated, created_at_ms, invalidated_at_ms, invalidation_reason,
          evaluated_at_ms)
       VALUES ('pack-post-backup', 'pack-identity-post-backup', 'request-post-backup',
               'context-run-post-backup', ?, ?, ?, 1, 'native-post-backup',
               'turn-1', 1, 0, '1', 'test', 'frozen source-derived context', 0, ?, NULL, NULL, ?)`,
      seeded.projectId,
      seeded.registrationId,
      seeded.connectorInstallationId,
      backedUpContextCreatedAt,
      backedUpContextCreatedAt,
    );
    db.run(
      `INSERT INTO ct_context_pack_items
         (pack_id, ordinal, cognition_id, cognitive_revision_id, type, effective_scope,
          statement, allowed_influence_json, source_ids_json, inclusion_codes_json)
       VALUES ('pack-post-backup', 0, ?, ?, 'UserPreference', 'PROJECT',
               'Backup cognition backed only by deleted source.', '["RETRIEVAL"]', ?, '["SYNTHETIC"]')`,
      backedUpCognitionId,
      backedUpRevisionId,
      JSON.stringify([deletedSourceId]),
    );
    const committedClaim = inboxRepo.claimSpecific(committedRow.inboxId, 30_000);
    if (committedClaim === null) {
      throw new Error('seed inbox row is not claimable');
    }
    inboxRepo.completeClaimCommitted(
      committedRow.inboxId,
      committedClaim.claimToken,
      turn1.sourceRevisionId,
      turn1.sourceGeneration,
    );
    const turn2 = commitSeedEvent(seeded, {
      ...commit,
      nativeTurnId: 'turn-2',
      payload: 'inbox-payload-marker',
    });
    const turn3Record = beginSeedTurn(seeded, 'native-post-backup', 'turn-3');
    const acceptedRow = inboxRepo.insertAccepted({
      identityKey: connectorEventIdentity(
        seeded,
        'native-post-backup',
        'turn-3',
      ),
      turnId: turn3Record.turnId,
      agentRegistrationId: seeded.registrationId,
      connectorInstallationId: seeded.connectorInstallationId,
      agentSessionGeneration: 1,
      projectId: seeded.projectId,
      projectResolution: 'AUTHORIZED_DEFAULT',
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
      occurredAtMs: null,
      capturedAtMs: 1,
    });
    void acceptedRow;
    db.run(
      `INSERT INTO ar_run_coordination_records
         (run_id, turn_id, agent_registration_id, connector_installation_id,
          agent_session_generation, project_id, native_session_id, native_turn_id,
          context_permission_generation, deletion_generation_observed,
          observability, state, created_at_ms)
       VALUES ('run-post-backup', ?, ?, ?, 1, ?, 'native-post-backup',
               'turn-1', 2, 0, 'UNOBSERVABLE', 'OPEN', 1)`,
      seeded.turns.find({
        agentRegistrationId: seeded.registrationId,
        connectorInstallationId: seeded.connectorInstallationId,
        nativeSessionId: 'native-post-backup',
        nativeTurnId: 'turn-1',
      })?.turnId as string,
      seeded.registrationId,
      seeded.connectorInstallationId,
      seeded.projectId,
    );

    const deps = makeDeps(dir, credentials);
    const backup = await createBackup(deps, db, undefined);

    // The user deletes the source AFTER the backup: content physically gone
    // from the current db, tombstone committed.
    const deletedIdentity = sourceIdentity(seeded, 'native-post-backup');
    deleteSeedSource(seeded, deletedIdentity);
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n,
    ).toBe(1);
    expect(
      db.get<{ n: number }>(
        `SELECT COUNT(*) AS n
         FROM se_content_objects WHERE payload = 'deleted-after-backup-marker'`,
      )?.n,
    ).toBe(0);

    const staged = await stageRestoredDatabase(deps, backup.path);
    const outcome = applyCurrentSafetyStateOrDefaultDeny(
      staged.stagingDb,
      { db, exists: true },
      { preview: staged.preview },
      reconcileDepsFor(dir, credentials),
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
        sourceTargetKey(deletedIdentity),
      ),
    ).not.toBeNull();
    expect(
      restored.get<{ source_id: string | null }>(
        `SELECT source_id FROM dl_deletion_tombstones
         WHERE target_type = 'source' AND target_key = ?`,
        sourceTargetKey(deletedIdentity),
      ),
    ).toEqual({ source_id: deletedSourceId });
    // ...AND the effect is turn-scoped: turn 1 and its run disappear, while
    // the neighbouring source and pending work in turns 2/3 survive.
    expect(restored.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n).toBe(1);
    expect(
      restored.get<{ source_revision_id: string }>(
        "SELECT source_revision_id FROM se_source_revisions WHERE native_turn_id = 'turn-2'",
      )?.source_revision_id,
    ).toBe(turn2.sourceRevisionId);
    expect(restored.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n).toBe(1);
    expect(
      restored.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_run_coordination_records')?.n,
    ).toBe(0);
    // The restore merge runs the complete delete graph before it removes the
    // Source owner rows. No stale support projection or frozen Context pack
    // can become visible again from the older backup.
    expect(
      restored.get<{ lifecycle: string }>(
        'SELECT lifecycle FROM cg_cognitions WHERE cognition_id = ?',
        backedUpCognitionId,
      ),
    ).toEqual({ lifecycle: 'WITHDRAWN' });
    expect(restored.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_cognition_fts')?.n).toBe(0);
    expect(
      restored.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM app_source_library_rows WHERE source_id = ?',
        deletedSourceId,
      )?.n,
    ).toBe(0);
    expect(
      restored.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM app_cognition_workshop_rows WHERE operation_id = ?',
        backedUpOperationId,
      )?.n,
    ).toBe(0);
    expect(
      restored.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM app_cognition_hive_cells WHERE cognition_id = ?',
        backedUpCognitionId,
      )?.n,
    ).toBe(0);
    expect(
      restored.get<{ invalidated_at_ms: number | null; invalidation_reason: string | null }>(
        "SELECT invalidated_at_ms, invalidation_reason FROM ct_context_packs WHERE pack_id = 'pack-post-backup'",
      ),
    ).toMatchObject({ invalidated_at_ms: expect.any(Number), invalidation_reason: 'SOURCE_DELETED' });
    expect(new SqliteDataLifecycleRepository(restored).displayCacheVersion()).toEqual({
      permissionGeneration: 3,
      deletionGeneration: 3,
    });
    const inboxRow = restored.get<{ status: string; payload: string | null }>(
      'SELECT status, payload FROM lag_connector_inbox WHERE identity_key = ?',
      connectorEventIdentity(seeded, 'native-post-backup', 'turn-3'),
    );
    expect(inboxRow).toMatchObject({ status: 'accepted', payload: 'pending-inbox-marker' });
    const committedInboxRow = restored.get<{
      status: string;
      payload: string | null;
      source_revision_id: string | null;
    }>(
      'SELECT status, payload, source_revision_id FROM lag_connector_inbox WHERE identity_key = ?',
      connectorEventIdentity(seeded, 'native-post-backup', 'turn-1'),
    );
    expect(committedInboxRow).toMatchObject({
      status: 'committed',
      payload: null,
      source_revision_id: null,
    });
    restored.close();
    // Not even as free-page bytes: the sealed staging image was compacted.
    expect(readFileSync(deps.dbPath).includes('deleted-after-backup-marker')).toBe(false);
    expect(readFileSync(deps.dbPath).includes('inbox-payload-marker')).toBe(true);
    expect(readFileSync(deps.dbPath).includes('pending-inbox-marker')).toBe(true);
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
        reconcileDepsFor(currentDir, credentials),
      ),
    ).toThrow(RestoreMayReintroduceOldData);
    stagedFirst.stagingDb.close();
    cleanupStagedRestore(stagedFirst.stagingPath);

    const staged = await stageRestoredDatabase(deps, backup.path);
    const outcome = applyCurrentSafetyStateOrDefaultDeny(
      staged.stagingDb,
      { db: null, exists: true },
      { confirmReintroduceOldData: true, preview: staged.preview },
      reconcileDepsFor(currentDir, credentials),
    );
    expect(outcome).toBe('default-deny');
    sealStagedDatabase(staged);
    adoptStagedDatabase(deps.dbPath, staged.stagingPath, () => undefined);

    const restored = reopenRestored(deps);
    // Default deny with a bumped generation: the backup's grant never applies.
    const deniedCapture = grantOverviewOf(restored, 'NEW_CONVERSATION_CAPTURE');
    expect(deniedCapture.generation).toBe(3);
    expect(deniedCapture.grants.length).toBeGreaterThan(0);
    expect(deniedCapture.grants.every((grant) => grant.state === 'revoked')).toBe(true);
    expect(new SqliteDataLifecycleRepository(restored).displayCacheVersion()).toEqual({
      permissionGeneration: 3,
      deletionGeneration: 3,
    });
    expect(
      new SqliteUserControlRepository(restored).listProjects().map((project) => project.name),
    ).toEqual(['Alpha']);
  });

  it('never widens the current scoped grant set from an older backup', async () => {
    const { backup, credentials } = await makeSourceBackup();

    // Current: the user-wide grant was revoked and only a Project-scoped
    // grant remains. The backup's user-wide grant must not come back.
    const currentDir = makeDir();
    const currentDb = buildDatabase(currentDir);
    const current = seedDomain(currentDb);
    current.dataLifecycle.grantScopedUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId: current.userControl.getState().userId,
    });
    revokeEveryGrantOfKind(current.dataLifecycle, 'NEW_CONVERSATION_CAPTURE');
    const scoped = current.dataLifecycle.grantScopedUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId: current.userControl.getState().userId,
      projectId: current.projectId,
    });

    const deps = makeDeps(currentDir, credentials);
    const staged = await stageRestoredDatabase(deps, backup.path);
    const outcome = applyCurrentSafetyStateOrDefaultDeny(
      staged.stagingDb,
      { db: currentDb, exists: true },
      { preview: staged.preview },
      reconcileDepsFor(currentDir, credentials),
    );
    expect(outcome).toBe('merged');
    sealStagedDatabase(staged);
    currentDb.close();
    adoptStagedDatabase(deps.dbPath, staged.stagingPath, () => undefined);

    const restored = reopenRestored(deps);
    const capture = grantOverviewOf(restored, 'NEW_CONVERSATION_CAPTURE');
    // The scoped grant's Project does not exist in the restored backup, so
    // the grant itself is dropped (never resurrected, never dangling); only
    // the current revoked user-wide grant survives as a row.
    expect(capture.grants).toHaveLength(1);
    expect(capture.grants[0]).toMatchObject({ state: 'revoked', projectId: null });
    expect(
      capture.grants.some((grant) => grant.permissionId === scoped.permissionId),
    ).toBe(false);
    // The epoch moved above both timelines: merge max plus the dangling drop.
    expect(capture.generation).toBeGreaterThanOrEqual(4);
    // Capture stays denied for the restored user.
    const userId = new SqliteUserControlRepository(restored).getOrCreate().userId;
    expect(
      new DataLifecycle(new SqliteDataLifecycleRepository(restored)).checkEligibility({
        useKind: 'NEW_CONVERSATION_CAPTURE',
        scope: {
          userId,
          agentRegistrationId: null,
          projectId: null,
          sourceId: null,
          operationId: null,
          processingLocation: null,
          providerId: null,
          profileGeneration: null,
        },
      }).eligible,
    ).toBe(false);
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
          reconcileDepsFor(currentDir, credentials),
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
      reconcileDepsFor(currentDir, credentials),
    );
    expect(outcome).toBe('default-deny');
    sealStagedDatabase(staged);
    adoptStagedDatabase(deps.dbPath, staged.stagingPath, () => undefined);
    const restored = reopenRestored(deps);
    const freshDenied = grantOverviewOf(restored, 'NEW_CONVERSATION_CAPTURE');
    expect(freshDenied.generation).toBe(3);
    expect(freshDenied.grants.every((grant) => grant.state === 'revoked')).toBe(true);
    expect(new SqliteDataLifecycleRepository(restored).displayCacheVersion()).toEqual({
      permissionGeneration: 3,
      deletionGeneration: 3,
    });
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
    writeFileSync(`${dbPath}-wal`, 'uncheckpointed-current');
    writeFileSync(`${dbPath}-shm`, 'current-index');
    const staging = join(dir, 'staging.db');
    writeFileSync(staging, 'broken-new');
    expect(() =>
      adoptStagedDatabase(dbPath, staging, () => {
        throw new Error('migration exploded');
      }),
    ).toThrow('migration exploded');
    expect(readFileSync(dbPath, 'utf8')).toBe('healthy-current');
    expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('uncheckpointed-current');
    expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('current-index');
    expect(existsSync(`${dbPath}.pre-restore`)).toBe(false);
  });

  it('restores the previous file when asynchronous stack validation fails', async () => {
    const dir = makeDir();
    const current = join(dir, 'sapilume.db');
    const staging = join(dir, 'staging.db');
    writeFileSync(current, 'CURRENT');
    writeFileSync(staging, 'STAGED');

    await expect(
      adoptStagedDatabaseAsync(current, staging, async (adoptedPath) => {
        expect(readFileSync(adoptedPath, 'utf8')).toBe('STAGED');
        throw new Error('candidate stack did not synchronize');
      }),
    ).rejects.toThrow('candidate stack did not synchronize');
    expect(readFileSync(current, 'utf8')).toBe('CURRENT');
  });

  it('preserves the adoption error and every rollback failure without hiding the recoverable copy', () => {
    const dir = makeDir();
    const current = join(dir, 'sapilume.db');
    const staging = join(dir, 'staging.db');
    writeFileSync(current, 'CURRENT');
    writeFileSync(`${current}-wal`, 'CURRENT-WAL');
    writeFileSync(staging, 'STAGED');

    let failure: unknown;
    try {
      adoptStagedDatabase(current, staging, (adoptedPath) => {
        rmSync(adoptedPath);
        mkdirSync(adoptedPath);
        mkdirSync(`${adoptedPath}-wal`);
        throw new Error('candidate adoption failed');
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors[0]).toMatchObject({
      message: 'candidate adoption failed',
    });
    const rollback = (failure as AggregateError).errors[1];
    expect(rollback).toBeInstanceOf(AggregateError);
    expect((rollback as AggregateError).errors.length).toBeGreaterThanOrEqual(2);
    expect(readFileSync(`${current}.pre-restore`, 'utf8')).toBe('CURRENT');
    expect(readFileSync(`${current}.pre-restore-wal`, 'utf8')).toBe('CURRENT-WAL');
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
    writeFileSync(`${dbPath}.pre-restore-wal`, 'the-uncheckpointed-data');
    writeFileSync(`${dbPath}.pre-restore-shm`, 'the-wal-index');
    recoverInterruptedSwitch(dbPath);
    expect(readFileSync(dbPath, 'utf8')).toBe('the-real-data');
    expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('the-uncheckpointed-data');
    expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('the-wal-index');
    expect(existsSync(`${dbPath}.pre-restore`)).toBe(false);
    // A healthy database is never disturbed.
    recoverInterruptedSwitch(dbPath);
    expect(readFileSync(dbPath, 'utf8')).toBe('the-real-data');
  });

  it('reassembles old WAL/SHM files left at the live path by a mid-move crash', () => {
    const dir = makeDir();
    const dbPath = join(dir, 'sapilume.db');
    writeFileSync(`${dbPath}.pre-restore`, 'the-real-data');
    writeFileSync(`${dbPath}-wal`, 'the-uncheckpointed-data');
    writeFileSync(`${dbPath}-shm`, 'the-wal-index');

    recoverInterruptedSwitch(dbPath);

    expect(readFileSync(dbPath, 'utf8')).toBe('the-real-data');
    expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('the-uncheckpointed-data');
    expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('the-wal-index');
  });

  it('preserves both sidecars when interrupted-switch ownership is ambiguous', () => {
    const dir = makeDir();
    const dbPath = join(dir, 'sapilume.db');
    writeFileSync(`${dbPath}.pre-restore`, 'the-real-data');
    writeFileSync(`${dbPath}.pre-restore-wal`, 'already-moved-wal');
    writeFileSync(`${dbPath}-wal`, 'second-wal');

    expect(() => recoverInterruptedSwitch(dbPath)).toThrow(
      'interrupted restore has conflicting SQLite sidecars',
    );
    expect(readFileSync(`${dbPath}.pre-restore-wal`, 'utf8')).toBe('already-moved-wal');
    expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('second-wal');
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
