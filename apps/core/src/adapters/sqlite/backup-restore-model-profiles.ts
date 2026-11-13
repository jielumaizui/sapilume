import { parseDataUseScopeJson } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { parseModelDestinationJson } from '../../modules/user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import type { SqliteDatabase, SqliteValue } from './database.js';
type Row = Record<string, SqliteValue>;

export function reconcileModelProfiles(db: SqliteDatabase, profiles: readonly Row[], now: number): void {
  db.run(
    `UPDATE uc_cognition_model_profiles SET state = 'retired', credential_ref = NULL,
    credential_fingerprint = NULL, capability_fingerprint = NULL, generation = generation + 1, updated_at_ms = ?`,
    now,
  );
  for (const row of profiles) {
    const columns = Object.keys(row);
    const updates = columns.filter((column) => column !== 'profile_id').map((column) => `${column} = excluded.${column}`);
    db.run(
      `INSERT INTO uc_cognition_model_profiles (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})
      ON CONFLICT(profile_id) DO UPDATE SET ${updates.join(',')}`,
      ...columns.map((column) => row[column] ?? null),
    );
  }
  const retained = new Set(profiles.map((row) => row['profile_id']));
  for (const row of db.all<Row>('SELECT * FROM uc_cognition_model_profiles')) {
    if (retained.has(row['profile_id'])) continue;
    db.run(
      `DELETE FROM uc_cognition_model_profiles WHERE profile_id = ?
      AND NOT EXISTS (SELECT 1 FROM ev_model_attempts WHERE profile_id = uc_cognition_model_profiles.profile_id)
      AND NOT EXISTS (SELECT 1 FROM ct_model_call_facts WHERE profile_id = uc_cognition_model_profiles.profile_id)
      AND NOT EXISTS (SELECT 1 FROM ct_evidence_qa_qualifications WHERE profile_id = uc_cognition_model_profiles.profile_id)
      AND NOT EXISTS (SELECT 1 FROM ct_model_route_inflight WHERE profile_id = uc_cognition_model_profiles.profile_id)`,
      row['profile_id'] ?? null,
    );
  }
}

export function reconcileModelRoleActivation(
  db: SqliteDatabase,
  currentProfiles: readonly Row[] | null,
  credentialPresent: ((credentialRef: string) => boolean) | undefined,
): void {
  if (currentProfiles === null) return;
  const activation = db.get<{
    origin: string;
    manual_base_profile_id: string | null;
    manual_base_generation: number | null;
  }>(`SELECT origin, manual_base_profile_id, manual_base_generation FROM uc_model_role_activation WHERE model_role = 'LLM'`);
  if (activation === undefined) throw new Error('current LLM activation provenance is missing');
  if (activation.origin === 'MANUAL') return;
  if (activation.origin !== 'EVOLUTION') throw new Error('current LLM activation provenance is invalid');
  const active = db.get<{ profile_id: string; generation: number }>(
    `SELECT profile_id, generation FROM uc_cognition_model_profiles WHERE model_role = 'LLM' AND state = 'active'`,
  );
  if (active === undefined) throw new Error('EV model route has no current active profile');
  if (db.run(`UPDATE uc_cognition_model_profiles SET state = 'retired' WHERE profile_id = ? AND state = 'active'`, active.profile_id).changes !== 1) {
    throw new Error('EV model route retirement failed');
  }
  const base =
    activation.manual_base_profile_id === null
      ? undefined
      : db.get<{
          profile_id: string;
          generation: number;
          state: string;
          destination_json: string;
          capability_fingerprint: string | null;
          credential_ref: string | null;
        }>(
          `SELECT profile_id, generation, state, destination_json, capability_fingerprint, credential_ref
      FROM uc_cognition_model_profiles WHERE profile_id = ? AND model_role = 'LLM'`,
          activation.manual_base_profile_id,
        );
  const grantedPurposes = (profileId: string, generation: number, destinationFingerprint: string) =>
    db.all<Row>('SELECT * FROM dl_data_use_grants ORDER BY rowid').flatMap((grant) => {
      if (grant['use_kind'] !== 'MODEL_PROCESSING' || grant['state'] !== 'granted') return [];
      const scope = parseDataUseScopeJson(String(grant['scope_json']));
      return scope.processingLocation.mode === 'EXACT' &&
        scope.processingLocation.value === 'REMOTE' &&
        scope.provider.mode === 'EXACT' &&
        scope.provider.value === profileId &&
        scope.profileGeneration.mode === 'EXACT' &&
        scope.profileGeneration.value === generation &&
        scope.modelRole.mode === 'EXACT' &&
        scope.modelRole.value === 'LLM' &&
        scope.modelPurpose.mode === 'EXACT' &&
        scope.destinationFingerprint.mode === 'EXACT' &&
        scope.destinationFingerprint.value === destinationFingerprint
        ? [scope.modelPurpose.value]
        : [];
    });
  if (base !== undefined && base.generation === activation.manual_base_generation && base.state === 'retired' && base.capability_fingerprint !== null) {
    const activeProfile = currentProfiles.find((profile) => profile['profile_id'] === active.profile_id);
    if (activeProfile === undefined) throw new Error('current EV model profile is missing');
    const activeDestination = modelDestinationFingerprint(parseModelDestinationJson(String(activeProfile['destination_json'])));
    const baseDestination = modelDestinationFingerprint(parseModelDestinationJson(base.destination_json));
    const used = grantedPurposes(active.profile_id, active.generation, activeDestination).filter(
      (purpose) => purpose === 'COGNITION_INTERPRETATION' || purpose === 'COGNITION_CONSOLIDATION' || purpose === 'EVIDENCE_ANSWER',
    );
    const eligible = grantedPurposes(base.profile_id, base.generation, baseDestination);
    const credentialRef = base.credential_ref;
    let credentialAvailable = credentialRef === null;
    if (credentialRef !== null && credentialPresent !== undefined) {
      try {
        credentialAvailable = credentialPresent(credentialRef);
      } catch {
        credentialAvailable = false;
      }
    }
    if (credentialAvailable && used.length > 0 && used.every((purpose) => eligible.includes(purpose))) {
      if (
        db.run(
          `UPDATE uc_cognition_model_profiles SET state = 'active' WHERE profile_id = ? AND state = 'retired' AND generation = ?`,
          base.profile_id,
          base.generation,
        ).changes !== 1
      )
        throw new Error('manual model route restoration failed');
    }
  }
  const changed = db.run(
    `UPDATE uc_model_role_activation SET origin = 'MANUAL', origin_activation_id = NULL,
       activation_revision = activation_revision + 1, switch_revision = switch_revision + 1
       WHERE model_role = 'LLM' AND origin = 'EVOLUTION'`,
  );
  if (changed.changes !== 1) throw new Error('EV model route provenance normalization failed');
}
