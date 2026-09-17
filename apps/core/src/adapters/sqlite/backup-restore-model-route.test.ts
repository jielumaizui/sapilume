import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { captureCurrentSecurityState, reconcileRestoredDatabase } from './backup-restore-support.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteModelProfileRepository } from './model-profile-repository.js';
import { SqliteUserControlRepository } from './user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { SqliteDataLifecycleRepository } from './data-lifecycle-repository.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';

const roots: string[] = [];
const databases: SqliteDatabase[] = [];
const destination = freezeModelDestination('https://models.example.com/v1/chat/completions')!;

afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function database(): SqliteDatabase {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p405-restore-'));
  roots.push(root);
  const db = openDatabase(join(root, 'sapilume.db'), 5_000);
  databases.push(db);
  runMigrations(db, defaultMigrationsDir);
  db.run('INSERT INTO app_installations VALUES (?, 43119, 1, NULL, NULL)', 'installation');
  new UserControl(new SqliteUserControlRepository(db), new SqliteModelProfileRepository(db)).getState();
  return db;
}

function profile(db: SqliteDatabase, id: string, state: 'active' | 'retired' | 'candidate') {
  new SqliteModelProfileRepository(db).insertProfile({
    profileId: id,
    role: 'LLM',
    adapterKind: 'OPENAI_COMPATIBLE',
    endpointUrl: 'https://models.example.com/v1/chat/completions',
    modelId: id,
    destination,
    credentialRef: null,
    credentialFingerprint: null,
    limits: { kind: 'LLM', inputBudgetTokens: 4096, outputBudgetTokens: 1024, timeoutMs: 30_000 },
    capabilityFingerprint: state === 'candidate' ? null : `sha256:${'a'.repeat(64)}`,
    state,
    generation: 1,
    createdAtMs: 1,
    updatedAtMs: 1,
  });
}

function grant(db: SqliteDatabase, profileId: string, purpose = 'COGNITION_INTERPRETATION') {
  const userId = new UserControl(new SqliteUserControlRepository(db), new SqliteModelProfileRepository(db)).getState().userId;
  new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db))).grantUse({
    useKind: 'MODEL_PROCESSING',
    userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: profileId,
      profileGeneration: 1,
      modelRole: 'LLM',
      modelPurpose: purpose,
      destinationFingerprint: modelDestinationFingerprint(destination),
    }),
  });
}

function active(db: SqliteDatabase): string | null {
  return db.get<{ profile_id: string }>(`SELECT profile_id FROM uc_cognition_model_profiles WHERE model_role='LLM' AND state='active'`)?.profile_id ?? null;
}

function activation(db: SqliteDatabase) {
  return db.get<{ origin: string; manual_base_profile_id: string | null }>(
    `SELECT origin, manual_base_profile_id FROM uc_model_role_activation WHERE model_role='LLM'`,
  );
}

describe('P4-05 backup restore LLM route provenance', () => {
  it('keeps the current manual C even if the archive used another route', () => {
    const current = database();
    profile(current, 'manual-c', 'active');
    current.run(`UPDATE uc_model_role_activation SET manual_base_profile_id='manual-c', manual_base_generation=1`);
    const staging = database();
    profile(staging, 'archive-b', 'active');
    reconcileRestoredDatabase({ staging, current: captureCurrentSecurityState(current), installationId: 'installation', controlCenterPort: 43119 });
    expect(active(staging)).toBe('manual-c');
    expect(activation(staging)).toMatchObject({ origin: 'MANUAL', manual_base_profile_id: 'manual-c' });
  });

  it('retires current EV B and restores the exact eligible manual A', () => {
    const current = database();
    profile(current, 'manual-a', 'retired');
    profile(current, 'evolution-b', 'active');
    current.run(`UPDATE uc_model_role_activation SET origin='EVOLUTION', origin_activation_id='approval-b',
      manual_base_profile_id='manual-a', manual_base_generation=1`);
    grant(current, 'manual-a');
    grant(current, 'evolution-b');
    const staging = database();
    reconcileRestoredDatabase({ staging, current: captureCurrentSecurityState(current), installationId: 'installation', controlCenterPort: 43119 });
    expect(active(staging)).toBe('manual-a');
    expect(staging.get<{ state: string }>(`SELECT state FROM uc_cognition_model_profiles WHERE profile_id='evolution-b'`)?.state).toBe('retired');
    expect(activation(staging)).toMatchObject({ origin: 'MANUAL', manual_base_profile_id: 'manual-a' });
  });

  it('leaves no active route when current EV B has no eligible manual A grant', () => {
    const current = database();
    profile(current, 'manual-a', 'retired');
    profile(current, 'evolution-b', 'active');
    current.run(`UPDATE uc_model_role_activation SET origin='EVOLUTION', origin_activation_id='approval-b',
      manual_base_profile_id='manual-a', manual_base_generation=1`);
    grant(current, 'evolution-b');
    const staging = database();
    reconcileRestoredDatabase({ staging, current: captureCurrentSecurityState(current), installationId: 'installation', controlCenterPort: 43119 });
    expect(active(staging)).toBeNull();
    expect(activation(staging)?.origin).toBe('MANUAL');
  });

  it('does not restore manual A when B also used Evidence QA but A lacks that grant', () => {
    const current = database();
    profile(current, 'manual-a', 'retired');
    profile(current, 'evolution-b', 'active');
    current.run(`UPDATE uc_model_role_activation SET origin='EVOLUTION', origin_activation_id='approval-b',
      manual_base_profile_id='manual-a', manual_base_generation=1`);
    grant(current, 'manual-a');
    grant(current, 'evolution-b');
    grant(current, 'evolution-b', 'EVIDENCE_ANSWER');
    const staging = database();
    reconcileRestoredDatabase({ staging, current: captureCurrentSecurityState(current), installationId: 'installation', controlCenterPort: 43119 });
    expect(active(staging)).toBeNull();
    expect(activation(staging)?.origin).toBe('MANUAL');
  });

  it('restores a credential-bound manual A only while its exact secret remains present', () => {
    const current = database();
    profile(current, 'manual-a', 'retired');
    profile(current, 'evolution-b', 'active');
    current.run(
      `UPDATE uc_cognition_model_profiles SET credential_ref='credential-a', credential_fingerprint=? WHERE profile_id='manual-a'`,
      `sha256:${'a'.repeat(64)}`,
    );
    current.run(`UPDATE uc_model_role_activation SET origin='EVOLUTION', origin_activation_id='approval-b',
      manual_base_profile_id='manual-a', manual_base_generation=1`);
    grant(current, 'manual-a');
    grant(current, 'evolution-b');
    const snapshot = captureCurrentSecurityState(current);
    const missing = database();
    reconcileRestoredDatabase({
      staging: missing,
      current: snapshot,
      installationId: 'installation',
      controlCenterPort: 43119,
      credentialPresent: () => false,
    });
    expect(active(missing)).toBeNull();
    const present = database();
    reconcileRestoredDatabase({
      staging: present,
      current: snapshot,
      installationId: 'installation',
      controlCenterPort: 43119,
      credentialPresent: (credentialRef) => credentialRef === 'credential-a',
    });
    expect(active(present)).toBe('manual-a');
  });

  it('defaults archive models to candidates with no manual base when there is no current security snapshot', () => {
    const staging = database();
    profile(staging, 'archive-b', 'active');
    reconcileRestoredDatabase({ staging, current: null, installationId: 'installation', controlCenterPort: 43119 });
    expect(active(staging)).toBeNull();
    expect(staging.get<{ state: string }>(`SELECT state FROM uc_cognition_model_profiles WHERE profile_id='archive-b'`)?.state).toBe('candidate');
    expect(activation(staging)).toMatchObject({ origin: 'MANUAL', manual_base_profile_id: null });
  });

  it('rejects a route-era archive with the provenance row missing', () => {
    const staging = database();
    staging.run(`DELETE FROM uc_model_role_activation WHERE model_role='LLM'`);
    expect(() => reconcileRestoredDatabase({ staging, current: null, installationId: 'installation', controlCenterPort: 43119 })).toThrow(
      'staging LLM activation provenance is missing',
    );
  });
});
