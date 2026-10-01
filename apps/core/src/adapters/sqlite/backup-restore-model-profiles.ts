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
