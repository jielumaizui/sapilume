import { ExternalSearchAuthorizationSchema, type ExternalSearchAuthorization } from '../../modules/data-lifecycle/external-search-authorization.js';
import { externalSearchScopeDigest } from '../../support/external-search-scope-digest.js';
import type { SqliteDatabase } from './database.js';

interface AuthorizationRow {
  authorization_id: string;
  user_id: string;
  generation: number;
  state: string;
  envelope_json: string;
  envelope_digest: string;
  search_permission_id: string;
  fetch_permission_id: string;
  approval_evidence_span_id: string;
  approval_command_id: string;
  profile_id: string;
  profile_generation: number;
  data_permission_generation: number;
  deletion_generation: number;
  restore_epoch: number;
  created_at_ms: number;
  updated_at_ms: number;
  revoked_at_ms: number | null;
}

/** DataLifecycle-owned envelope only; grants stay in the existing grant owner. */
export class SqliteExternalSearchAuthorizationStore {
  constructor(private readonly db: SqliteDatabase) {}

  read(userId: string): ExternalSearchAuthorization | null {
    const row = this.db.get<AuthorizationRow>('SELECT * FROM dl_external_search_authorizations WHERE user_id = ?', userId);
    if (row === undefined) return null;
    try {
      const record = ExternalSearchAuthorizationSchema.parse({
        authorizationId: row.authorization_id,
        userId: row.user_id,
        generation: row.generation,
        state: row.state,
        scope: JSON.parse(row.envelope_json),
        scopeDigest: row.envelope_digest,
        searchPermissionId: row.search_permission_id,
        fetchPermissionId: row.fetch_permission_id,
        approvalEvidenceSpanId: row.approval_evidence_span_id,
        approvalCommandId: row.approval_command_id,
        profileId: row.profile_id,
        profileGeneration: row.profile_generation,
        dataPermissionGeneration: row.data_permission_generation,
        deletionGeneration: row.deletion_generation,
        restoreEpoch: row.restore_epoch,
        createdAtMs: row.created_at_ms,
        updatedAtMs: row.updated_at_ms,
        revokedAtMs: row.revoked_at_ms,
      });
      if (externalSearchScopeDigest(record.scope) !== record.scopeDigest) throw new Error('EXTERNAL_SEARCH_AUTHORIZATION_CORRUPT');
      return record;
    } catch {
      throw new Error('EXTERNAL_SEARCH_AUTHORIZATION_CORRUPT');
    }
  }

  save(input: ExternalSearchAuthorization, expectedGeneration: number): ExternalSearchAuthorization {
    const record = ExternalSearchAuthorizationSchema.parse(input);
    if (externalSearchScopeDigest(record.scope) !== record.scopeDigest) throw new Error('EXTERNAL_SEARCH_AUTHORIZATION_CORRUPT');
    const existing = this.read(record.userId);
    if ((existing?.generation ?? 0) !== expectedGeneration || record.generation !== expectedGeneration + 1)
      throw new Error('EXTERNAL_SEARCH_AUTHORIZATION_STALE');
    if (existing === null) {
      this.db.run(
        `INSERT INTO dl_external_search_authorizations (
          authorization_id, user_id, generation, state, envelope_json, envelope_digest,
          search_permission_id, fetch_permission_id, approval_evidence_span_id, approval_command_id,
          profile_id, profile_generation, data_permission_generation, deletion_generation,
          restore_epoch, created_at_ms, updated_at_ms, revoked_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.authorizationId,
        record.userId,
        record.generation,
        record.state,
        JSON.stringify(record.scope),
        record.scopeDigest,
        record.searchPermissionId,
        record.fetchPermissionId,
        record.approvalEvidenceSpanId,
        record.approvalCommandId,
        record.profileId,
        record.profileGeneration,
        record.dataPermissionGeneration,
        record.deletionGeneration,
        record.restoreEpoch,
        record.createdAtMs,
        record.updatedAtMs,
        record.revokedAtMs,
      );
    } else {
      const changed = this.db.run(
        `UPDATE dl_external_search_authorizations SET generation = ?, state = ?, envelope_json = ?, envelope_digest = ?,
          search_permission_id = ?, fetch_permission_id = ?, approval_evidence_span_id = ?, approval_command_id = ?,
          profile_id = ?, profile_generation = ?, data_permission_generation = ?, deletion_generation = ?,
          restore_epoch = ?, updated_at_ms = ?, revoked_at_ms = ? WHERE user_id = ? AND generation = ?`,
        record.generation,
        record.state,
        JSON.stringify(record.scope),
        record.scopeDigest,
        record.searchPermissionId,
        record.fetchPermissionId,
        record.approvalEvidenceSpanId,
        record.approvalCommandId,
        record.profileId,
        record.profileGeneration,
        record.dataPermissionGeneration,
        record.deletionGeneration,
        record.restoreEpoch,
        record.updatedAtMs,
        record.revokedAtMs,
        record.userId,
        expectedGeneration,
      ).changes;
      if (changed !== 1) throw new Error('EXTERNAL_SEARCH_AUTHORIZATION_STALE');
    }
    return record;
  }
}
