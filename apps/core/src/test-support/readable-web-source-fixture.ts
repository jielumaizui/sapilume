import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SourceWebCommitService } from '../modules/source-evidence/source-web-commit-service.js';

/** Synthetic provider facts followed by the real SourceEvidence commit owner. No network or grant. */
export function commitReadableWebFixture(
  database: Pick<SqliteDatabase, 'run'>,
  service: Pick<SourceWebCommitService, 'commit'>,
  userId: string,
  nowMs: number,
) {
  const digest = 'a'.repeat(64);
  database.run(
    `INSERT INTO se_external_search_operations (
         operation_id, user_id, trigger_kind, priority_rank, status,
         gap_id, gap_generation, judgment_revision_id, checkpoint_id,
         initial_plan_id, initial_plan_digest, current_plan_id, current_plan_digest,
         current_plan_generation, round_cursor, causal_root_ref, auto_search_depth,
         profile_id, profile_generation, destination_fingerprint, credential_ref,
         credential_slot_ordinal, quota_pool_ref, authorization_id, authorization_generation,
         search_permission_id, fetch_permission_id, data_permission_generation,
         deletion_generation, restore_epoch, reserved_search_requests,
         reserved_search_credits, reserved_fetch_requests, reserved_fetch_bytes,
         reserved_cost_microusd, maximum_fetch_bytes, budget_day_key, budget_month_key,
         not_before_ms, generation, created_at_ms, updated_at_ms
       ) VALUES (
         'operation-1', ?, 'USER_REQUEST', 0, 'FETCHING',
         'gap-1', 1, 'revision-1', 'checkpoint-1',
         'plan-1', ?, 'plan-1', ?, 1, 1, 'user-request:span-1', 0,
         'profile-1', 1, 'destination-1', 'credential-1', 1, 'default',
         'authorization-1', 1, 'search-grant', 'fetch-grant', 2, 0, 0,
         0, 0, 0, 0, 0, 20480, '2026-09-23', '2026-09', ?, 1, ?, ?
       )`,
    userId,
    digest,
    digest,
    nowMs,
    nowMs,
    nowMs,
  );
  database.run(
    `INSERT INTO se_external_search_results (
         result_id, operation_id, round_ordinal, result_ordinal, title,
         canonical_url, published_at_ms, provider_score, metadata_digest,
         provenance_group_key, fetch_state, rejection_reason, created_at_ms
       ) VALUES ('result-1', 'operation-1', 1, 1, 'Public report',
                 'https://example.org/report', ?, 0.9, ?, ?, 'NOT_ATTEMPTED', NULL, ?)`,
    nowMs - 1_000,
    digest,
    digest,
    nowMs,
  );
  const web = service.commit({
    operationId: 'operation-1',
    resultId: 'result-1',
    userId,
    displayName: 'Public report',
    resultUrl: 'https://example.org/report',
    canonicalUrl: 'https://example.org/report',
    originalBytes: Buffer.from('Public report paragraph.'),
    canonicalBytes: Buffer.from('Public report paragraph.'),
    parserId: 'text',
    parserVersion: 1,
    licensingClass: 'DECLARED_CC0',
    warnings: [],
    permissionGeneration: 2,
    deletionGeneration: 0,
    retrievedAtMs: nowMs,
    publishedAtMs: nowMs - 1_000,
    author: 'Researcher',
    publisher: 'Example Institute',
    expiresAtMs: nowMs + 30 * 86_400_000,
    provenanceGroupKey: digest,
  });
  return web;
}
