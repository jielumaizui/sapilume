import {
  CognitionModelProfileSchema,
  type CognitionModelProfile,
} from '../../modules/user-control/user-control-contract.js';
import { UserControlStateCorrupt } from '../../modules/user-control/user-control.js';
import type { ModelProfileRepository } from '../../modules/user-control/user-control.js';
import type { SqliteDatabase } from './database.js';

interface ProfileRow {
  profile_id: string;
  adapter_kind: string;
  endpoint_url: string;
  model_id: string;
  processing_location: string;
  credential_ref: string | null;
  credential_fingerprint: string | null;
  input_budget_tokens: number;
  output_budget_tokens: number;
  timeout_ms: number;
  state: string;
  generation: number;
  created_at_ms: number;
  updated_at_ms: number;
}

const PROFILE_SELECT = `SELECT profile_id, adapter_kind, endpoint_url, model_id,
       processing_location, credential_ref, credential_fingerprint,
       input_budget_tokens, output_budget_tokens, timeout_ms, state,
       generation, created_at_ms, updated_at_ms
  FROM uc_cognition_model_profiles`;

/** SQLite adapter for CognitionModelProfile non-secret state (uc_*). */
export class SqliteModelProfileRepository implements ModelProfileRepository {
  constructor(private readonly db: SqliteDatabase) {}

  listProfiles(): CognitionModelProfile[] {
    return this.db
      .all<ProfileRow>(`${PROFILE_SELECT} ORDER BY updated_at_ms DESC, profile_id`)
      .map((row) => this.toProfile(row));
  }

  findProfileById(profileId: string): CognitionModelProfile | null {
    const row = this.db.get<ProfileRow>(`${PROFILE_SELECT} WHERE profile_id = ?`, profileId);
    return row === undefined ? null : this.toProfile(row);
  }

  insertProfile(profile: CognitionModelProfile): void {
    const result = this.db.run(
      `INSERT INTO uc_cognition_model_profiles (
         profile_id, adapter_kind, endpoint_url, model_id, processing_location,
         credential_ref, credential_fingerprint, input_budget_tokens,
         output_budget_tokens, timeout_ms, state, generation,
         created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      profile.profileId,
      profile.adapterKind,
      profile.endpointUrl,
      profile.modelId,
      profile.processingLocation,
      profile.credentialRef,
      profile.credentialFingerprint,
      profile.inputBudgetTokens,
      profile.outputBudgetTokens,
      profile.timeoutMs,
      profile.state,
      profile.generation,
      profile.createdAtMs,
      profile.updatedAtMs,
    );
    if (result.changes !== 1) {
      throw new UserControlStateCorrupt();
    }
  }

  /**
   * Candidate edit with a generation CAS: provider/model/location/credential
   * changes advance the profile generation so older scoped grants stop
   * matching. State transitions are F1-04's smoke/activate consumer.
   */
  updateCandidateProfile(input: {
    profileId: string;
    endpointUrl: string;
    modelId: string;
    processingLocation: 'LOCAL' | 'REMOTE';
    credentialRef: string | null;
    credentialFingerprint: string | null;
    inputBudgetTokens: number;
    outputBudgetTokens: number;
    timeoutMs: number;
    expectedGeneration: number;
  }): number | null {
    const result = this.db.run(
      `UPDATE uc_cognition_model_profiles
       SET endpoint_url = ?, model_id = ?, processing_location = ?,
           credential_ref = ?, credential_fingerprint = ?,
           input_budget_tokens = ?, output_budget_tokens = ?, timeout_ms = ?,
           generation = generation + 1, updated_at_ms = ?
       WHERE profile_id = ? AND state = 'candidate' AND generation = ?`,
      input.endpointUrl,
      input.modelId,
      input.processingLocation,
      input.credentialRef,
      input.credentialFingerprint,
      input.inputBudgetTokens,
      input.outputBudgetTokens,
      input.timeoutMs,
      Date.now(),
      input.profileId,
      input.expectedGeneration,
    );
    if (result.changes === 0) {
      return null;
    }
    return this.findProfileById(input.profileId)?.generation ?? null;
  }

  private toProfile(row: ProfileRow): CognitionModelProfile {
    const parsed = CognitionModelProfileSchema.safeParse({
      profileId: row.profile_id,
      adapterKind: row.adapter_kind,
      endpointUrl: row.endpoint_url,
      modelId: row.model_id,
      processingLocation: row.processing_location,
      credentialRef: row.credential_ref,
      credentialFingerprint: row.credential_fingerprint,
      inputBudgetTokens: row.input_budget_tokens,
      outputBudgetTokens: row.output_budget_tokens,
      timeoutMs: row.timeout_ms,
      state: row.state,
      generation: row.generation,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
    });
    if (!parsed.success) {
      throw new UserControlStateCorrupt();
    }
    return parsed.data;
  }
}
