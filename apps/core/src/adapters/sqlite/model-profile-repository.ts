import { randomUUID } from 'node:crypto';
import {
  canonicalModelDestinationJson,
  CognitionModelProfileSchema,
  parseModelDestinationJson,
  type CognitionModelProfile,
  type ModelAdapterKind,
} from '../../modules/user-control/user-control-contract.js';
import { UserControlStateCorrupt } from '../../modules/user-control/user-control.js';
import type { LlmRoleActivation, ModelProfileRepository } from '../../modules/user-control/user-control.js';
import type { SqliteDatabase } from './database.js';

interface ProfileRow {
  profile_id: string;
  model_role: string;
  adapter_kind: string;
  endpoint_url: string;
  model_id: string;
  destination_json: string;
  credential_ref: string | null;
  credential_fingerprint: string | null;
  limits_json: string;
  capability_fingerprint: string | null;
  state: string;
  generation: number;
  created_at_ms: number;
  updated_at_ms: number;
}

const PROFILE_SELECT = `SELECT profile_id, model_role, adapter_kind, endpoint_url, model_id,
       destination_json, credential_ref, credential_fingerprint,
       limits_json,
       capability_fingerprint, state,
       generation, created_at_ms, updated_at_ms
  FROM uc_cognition_model_profiles`;

/** SQLite adapter for CognitionModelProfile non-secret state (uc_*). */
export class SqliteModelProfileRepository implements ModelProfileRepository {
  constructor(private readonly db: SqliteDatabase) {}

  listProfiles(): CognitionModelProfile[] {
    return this.db.all<ProfileRow>(`${PROFILE_SELECT} ORDER BY updated_at_ms DESC, profile_id`).map((row) => this.toProfile(row));
  }

  findProfileById(profileId: string): CognitionModelProfile | null {
    const row = this.db.get<ProfileRow>(`${PROFILE_SELECT} WHERE profile_id = ?`, profileId);
    return row === undefined ? null : this.toProfile(row);
  }

  llmActivation(): LlmRoleActivation {
    const row = this.db.get<{
      activation_revision: number;
      switch_revision: number;
      origin: 'MANUAL' | 'EVOLUTION';
      origin_activation_id: string | null;
      manual_base_profile_id: string | null;
      manual_base_generation: number | null;
    }>(`SELECT activation_revision, switch_revision, origin, origin_activation_id, manual_base_profile_id, manual_base_generation
        FROM uc_model_role_activation WHERE model_role = 'LLM'`);
    if (row === undefined) throw new UserControlStateCorrupt();
    return {
      revision: row.activation_revision,
      switchRevision: row.switch_revision,
      origin: row.origin,
      activationId: row.origin_activation_id,
      manualBaseProfileId: row.manual_base_profile_id,
      manualBaseGeneration: row.manual_base_generation,
    };
  }

  insertProfile(profile: CognitionModelProfile): void {
    const result = this.db.run(
      `INSERT INTO uc_cognition_model_profiles (
         profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
         credential_ref, credential_fingerprint, limits_json,
         capability_fingerprint, state, generation, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      profile.profileId,
      profile.role,
      profile.adapterKind,
      profile.endpointUrl,
      profile.modelId,
      canonicalModelDestinationJson(profile.destination),
      profile.credentialRef,
      profile.credentialFingerprint,
      JSON.stringify(profile.limits),
      profile.capabilityFingerprint,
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
   * matching. Editing any live profile — candidate, verified or active —
   * returns it to the unverified candidate state (F1-04): a changed profile
   * must be smoked and activated again.
   */
  updateCandidateProfile(input: {
    adapterKind: ModelAdapterKind;
    profileId: string;
    endpointUrl: string;
    modelId: string;
    destinationJson: string;
    credentialRef: string | null;
    credentialFingerprint: string | null;
    limitsJson: string;
    expectedGeneration: number;
    credentialCleanup: import('../../modules/user-control/user-control.js').CredentialCleanupRequest | null;
  }): number | null {
    return this.db.transaction(() => {
      const previous = this.findProfileById(input.profileId);
      const result = this.db.run(
        `UPDATE uc_cognition_model_profiles
         SET adapter_kind = ?, endpoint_url = ?, model_id = ?, destination_json = ?,
             credential_ref = ?, credential_fingerprint = ?,
             limits_json = ?,
             state = 'candidate', generation = generation + 1, updated_at_ms = ?,
             capability_fingerprint = NULL
         WHERE profile_id = ? AND state IN ('candidate', 'verified', 'active') AND generation = ?`,
        input.adapterKind,
        input.endpointUrl,
        input.modelId,
        input.destinationJson,
        input.credentialRef,
        input.credentialFingerprint,
        input.limitsJson,
        Date.now(),
        input.profileId,
        input.expectedGeneration,
      );
      if (result.changes === 0) return null;
      if (previous?.role === 'LLM' && previous.state === 'active') {
        const changed = this.db.run(
          `UPDATE uc_model_role_activation SET activation_revision = activation_revision + 1,
             switch_revision = switch_revision + 1,
             origin = 'MANUAL', origin_activation_id = NULL WHERE model_role = 'LLM'`,
        );
        if (changed.changes !== 1) throw new UserControlStateCorrupt();
      }
      if (input.credentialCleanup !== null) {
        this.enqueueCredentialCleanup(input.credentialCleanup);
      }
      return this.findProfileById(input.profileId)?.generation ?? null;
    });
  }

  /**
   * The F1-04 verification receipt: a successful smoke moves candidate (or
   * re-smoked verified) to verified with the SAME generation (CAS) and the
   * smoke timestamp; writing the receipt never bumps the generation and
   * never invalidates itself. Capability stays bound to the generation:
   * structured-output support is proven by the smoke and the context/output
   * limits are the generation-bound declared budgets.
   */
  transitionProfileToVerified(input: {
    profileId: string;
    expectedGeneration: number;
    smokedAtMs: number;
    capabilityFingerprint: string;
    allowRetired?: boolean;
  }): boolean {
    const result = this.db.run(
      `UPDATE uc_cognition_model_profiles
       SET state = 'verified', updated_at_ms = ?, capability_fingerprint = ?
       WHERE profile_id = ? AND state ${input.allowRetired ? "= 'retired'" : "IN ('candidate', 'verified')"} AND generation = ?`,
      input.smokedAtMs,
      input.capabilityFingerprint,
      input.profileId,
      input.expectedGeneration,
    );
    return result.changes === 1;
  }

  /**
   * Activation CAS (exactly one active): retires the current active profile
   * and moves the verified candidate to active in one transaction. The
   * smoke timestamp (updated_at_ms) is preserved so the receipt stays
   * auditable; the partial unique index enforces the single-active invariant.
   */
  activateProfile(input: { profileId: string; expectedGeneration: number; origin: 'MANUAL' | 'EVOLUTION'; activationId?: string }): boolean {
    return this.db.transaction(() => {
      const profile = this.findProfileById(input.profileId);
      if (profile === null || profile.state !== 'verified' || profile.generation !== input.expectedGeneration) return false;
      if (input.origin === 'EVOLUTION' && (profile.role !== 'LLM' || !input.activationId)) throw new UserControlStateCorrupt();
      this.db.run(
        `UPDATE uc_cognition_model_profiles SET state = 'retired'
         WHERE state = 'active' AND model_role = ? AND profile_id != ?`,
        profile.role,
        input.profileId,
      );
      const result = this.db.run(
        `UPDATE uc_cognition_model_profiles SET state = 'active'
         WHERE profile_id = ? AND state = 'verified' AND generation = ?`,
        input.profileId,
        input.expectedGeneration,
      );
      if (result.changes !== 1) throw new UserControlStateCorrupt();
      if (profile.role === 'LLM') {
        const updated = this.db.run(
          `UPDATE uc_model_role_activation
           SET activation_revision = activation_revision + 1, switch_revision = switch_revision + 1,
               origin = ?, origin_activation_id = ?,
               manual_base_profile_id = CASE WHEN ? = 'MANUAL' THEN ? ELSE manual_base_profile_id END,
               manual_base_generation = CASE WHEN ? = 'MANUAL' THEN ? ELSE manual_base_generation END
           WHERE model_role = 'LLM'`,
          input.origin,
          input.origin === 'EVOLUTION' ? (input.activationId ?? null) : null,
          input.origin,
          input.profileId,
          input.origin,
          input.expectedGeneration,
        );
        if (updated.changes !== 1) throw new UserControlStateCorrupt();
      }
      return true;
    });
  }

  adoptActiveAsManual(input: { profileId: string; expectedGeneration: number; expectedRevision: number }): boolean {
    return (
      this.db.run(
        `UPDATE uc_model_role_activation
       SET activation_revision = activation_revision + 1, origin = 'MANUAL', origin_activation_id = NULL,
           manual_base_profile_id = ?, manual_base_generation = ?
       WHERE model_role = 'LLM' AND origin = 'EVOLUTION' AND activation_revision = ?
         AND EXISTS (SELECT 1 FROM uc_cognition_model_profiles
           WHERE profile_id = ? AND model_role = 'LLM' AND state = 'active' AND generation = ?)`,
        input.profileId,
        input.expectedGeneration,
        input.expectedRevision,
        input.profileId,
        input.expectedGeneration,
      ).changes === 1
    );
  }

  rebindLlmApproval(input: {
    profileId: string;
    expectedGeneration: number;
    expectedRevision: number;
    previousActivationId: string;
    activationId: string;
  }): boolean {
    return (
      this.db.run(
        `UPDATE uc_model_role_activation SET activation_revision = activation_revision + 1,
         origin_activation_id = ?
       WHERE model_role = 'LLM' AND origin = 'EVOLUTION' AND activation_revision = ?
         AND origin_activation_id = ?
         AND EXISTS (SELECT 1 FROM uc_cognition_model_profiles
           WHERE profile_id = ? AND model_role = 'LLM' AND state = 'active' AND generation = ?)`,
        input.activationId,
        input.expectedRevision,
        input.previousActivationId,
        input.profileId,
        input.expectedGeneration,
      ).changes === 1
    );
  }

  restoreApprovedLlm(input: {
    currentProfileId: string;
    currentGeneration: number;
    expectedRevision: number;
    previousActivationId: string;
    targetProfileId: string | null;
    targetGeneration: number | null;
    nextOrigin: 'MANUAL' | 'EVOLUTION';
    nextActivationId: string | null;
  }): boolean {
    return this.db.transaction(() => {
      const role = this.llmActivation();
      const current = this.findProfileById(input.currentProfileId);
      if (
        role.origin !== 'EVOLUTION' ||
        role.activationId !== input.previousActivationId ||
        role.revision !== input.expectedRevision ||
        current?.role !== 'LLM' ||
        current.state !== 'active' ||
        current.generation !== input.currentGeneration ||
        (input.targetProfileId === null) !== (input.targetGeneration === null) ||
        (input.nextOrigin === 'MANUAL') !== (input.nextActivationId === null)
      )
        return false;
      const target = input.targetProfileId === null ? null : this.findProfileById(input.targetProfileId);
      if (
        target !== null &&
        (target.role !== 'LLM' ||
          target.generation !== input.targetGeneration ||
          !['retired', 'verified'].includes(target.state) ||
          target.capabilityFingerprint === null)
      )
        return false;
      if (input.targetProfileId !== null && target === null) return false;
      if (
        this.db.run(
          `UPDATE uc_cognition_model_profiles SET state = 'retired', updated_at_ms = ?
        WHERE profile_id = ? AND state = 'active' AND generation = ?`,
          Date.now(),
          input.currentProfileId,
          input.currentGeneration,
        ).changes !== 1
      )
        throw new UserControlStateCorrupt();
      if (target !== null) {
        if (
          this.db.run(
            `UPDATE uc_cognition_model_profiles SET state = 'active'
          WHERE profile_id = ? AND generation = ? AND state IN ('retired', 'verified')`,
            target.profileId,
            target.generation,
          ).changes !== 1
        )
          throw new UserControlStateCorrupt();
      }
      if (
        this.db.run(
          `UPDATE uc_model_role_activation SET activation_revision = activation_revision + 1,
          switch_revision = switch_revision + 1,
          origin = ?, origin_activation_id = ?
          WHERE model_role = 'LLM' AND activation_revision = ? AND origin = 'EVOLUTION' AND origin_activation_id = ?`,
          input.nextOrigin,
          input.nextActivationId,
          input.expectedRevision,
          input.previousActivationId,
        ).changes !== 1
      )
        throw new UserControlStateCorrupt();
      return true;
    });
  }

  retireBackup(input: {
    profileId: string;
    expectedGeneration: number;
    credentialCleanup: import('../../modules/user-control/user-control.js').CredentialCleanupRequest | null;
  }): boolean {
    return this.db.transaction(() => {
      const changed = this.db.run(
        `UPDATE uc_cognition_model_profiles SET state = 'retired', generation = generation + 1,
           capability_fingerprint = NULL, credential_ref = NULL, credential_fingerprint = NULL, updated_at_ms = ?
         WHERE profile_id = ? AND generation = ? AND state IN ('candidate', 'verified')`,
        Date.now(),
        input.profileId,
        input.expectedGeneration,
      ).changes;
      if (changed === 1 && input.credentialCleanup !== null) this.enqueueCredentialCleanup(input.credentialCleanup);
      return changed === 1;
    });
  }

  enqueueCredentialCleanup(input: import('../../modules/user-control/user-control.js').CredentialCleanupRequest): void {
    this.db.run(
      `INSERT INTO uc_credential_cleanup_operations (
         cleanup_id, service, account, owner_kind, owner_id, status, due_at_ms, created_at_ms
       ) VALUES (?, ?, ?, 'MODEL_PROFILE', ?, 'PENDING', ?, ?)
       ON CONFLICT(service, account) DO NOTHING`,
      input.cleanupId,
      input.service,
      input.account,
      input.ownerId,
      input.createdAtMs,
      input.createdAtMs,
    );
  }

  completeCredentialCleanup(cleanupId: string, completedAtMs: number): boolean {
    return (
      this.db.run(
        `UPDATE uc_credential_cleanup_operations
       SET status = 'COMPLETED', completed_at_ms = ?, claim_token = NULL, lease_until_ms = NULL
       WHERE cleanup_id = ? AND status IN ('PENDING', 'CLAIMED')`,
        completedAtMs,
        cleanupId,
      ).changes === 1
    );
  }

  claimCredentialCleanups(nowMs: number, limit: number, leaseMs: number): import('../../modules/user-control/user-control.js').CredentialCleanupClaim[] {
    if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(leaseMs) || leaseMs < 1) {
      throw new UserControlStateCorrupt();
    }
    return this.db.transaction(() =>
      this.db
        .all<{
          cleanup_id: string;
          service: string;
          account: string;
          owner_id: string;
          attempt_count: number;
          created_at_ms: number;
        }>(
          `SELECT cleanup_id, service, account, owner_id, attempt_count, created_at_ms
       FROM uc_credential_cleanup_operations
       WHERE status = 'PENDING' AND due_at_ms <= ?
       ORDER BY due_at_ms, cleanup_id LIMIT ?`,
          nowMs,
          limit,
        )
        .flatMap((row) => {
          const claimToken = randomUUID();
          const leaseUntilMs = nowMs + leaseMs;
          const changed = this.db.run(
            `UPDATE uc_credential_cleanup_operations
         SET status = 'CLAIMED', claim_token = ?, lease_until_ms = ?
         WHERE cleanup_id = ? AND status = 'PENDING' AND due_at_ms <= ?`,
            claimToken,
            leaseUntilMs,
            row.cleanup_id,
            nowMs,
          ).changes;
          return changed === 1
            ? [
                {
                  cleanupId: row.cleanup_id,
                  service: row.service,
                  account: row.account,
                  ownerId: row.owner_id,
                  createdAtMs: row.created_at_ms,
                  attemptCount: row.attempt_count,
                  claimToken,
                  leaseUntilMs,
                },
              ]
            : [];
        }),
    );
  }

  findClaimedCredentialCleanup(claimToken: string): import('../../modules/user-control/user-control.js').CredentialCleanupClaim | null {
    const row = this.db.get<{
      cleanup_id: string;
      service: string;
      account: string;
      owner_id: string;
      attempt_count: number;
      created_at_ms: number;
      lease_until_ms: number;
    }>(
      `SELECT cleanup_id, service, account, owner_id, attempt_count, created_at_ms, lease_until_ms
       FROM uc_credential_cleanup_operations
       WHERE status = 'CLAIMED' AND claim_token = ?`,
      claimToken,
    );
    return row === undefined
      ? null
      : {
          cleanupId: row.cleanup_id,
          service: row.service,
          account: row.account,
          ownerId: row.owner_id,
          createdAtMs: row.created_at_ms,
          attemptCount: row.attempt_count,
          claimToken,
          leaseUntilMs: row.lease_until_ms,
        };
  }

  renewCredentialCleanupClaim(claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE uc_credential_cleanup_operations SET lease_until_ms = ?
       WHERE status = 'CLAIMED' AND claim_token = ?`,
        leaseUntilMs,
        claimToken,
      ).changes === 1
    );
  }

  completeCredentialCleanupClaim(claimToken: string, completedAtMs: number): boolean {
    return (
      this.db.run(
        `UPDATE uc_credential_cleanup_operations
       SET status = 'COMPLETED', completed_at_ms = ?, claim_token = NULL,
           lease_until_ms = NULL, last_error_code = NULL
       WHERE status = 'CLAIMED' AND claim_token = ?`,
        completedAtMs,
        claimToken,
      ).changes === 1
    );
  }

  failCredentialCleanupClaim(input: { claimToken: string; failedAtMs: number; errorCode: string; nextDueAtMs: number | null }): boolean {
    return (
      this.db.run(
        `UPDATE uc_credential_cleanup_operations
       SET status = ?, attempt_count = attempt_count + 1, due_at_ms = ?,
           claim_token = NULL, lease_until_ms = NULL, last_error_code = ?
       WHERE status = 'CLAIMED' AND claim_token = ?`,
        input.nextDueAtMs === null ? 'FAILED' : 'PENDING',
        input.nextDueAtMs ?? input.failedAtMs,
        input.errorCode,
        input.claimToken,
      ).changes === 1
    );
  }

  recoverExpiredCredentialCleanupClaims(nowMs: number): number {
    return this.db.run(
      `UPDATE uc_credential_cleanup_operations
       SET status = 'PENDING', due_at_ms = ?, claim_token = NULL,
           lease_until_ms = NULL, last_error_code = 'CREDENTIAL_CLEANUP_LEASE_EXPIRED'
       WHERE status = 'CLAIMED' AND lease_until_ms <= ?`,
      nowMs,
      nowMs,
    ).changes;
  }

  private toProfile(row: ProfileRow): CognitionModelProfile {
    let limits: unknown;
    try {
      limits = JSON.parse(row.limits_json);
    } catch {
      throw new UserControlStateCorrupt();
    }
    const parsed = CognitionModelProfileSchema.safeParse({
      profileId: row.profile_id,
      role: row.model_role,
      adapterKind: row.adapter_kind,
      endpointUrl: row.endpoint_url,
      modelId: row.model_id,
      destination: parseModelDestinationJson(row.destination_json),
      credentialRef: row.credential_ref,
      credentialFingerprint: row.credential_fingerprint,
      limits,
      capabilityFingerprint: row.capability_fingerprint,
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
