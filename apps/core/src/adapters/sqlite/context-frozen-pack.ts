import type { SqliteDatabase } from './database.js';
import type { ContextPackSnapshot } from '../../modules/context/context-contract.js';
import { CONTEXT_RENDERER_VERSION } from '../../modules/context/context-contract.js';
import { contextQueryDigest, readContextRequestIdentity } from '../../modules/context/context-request-identity.js';
import { dataUseGrantCovers, exactDataUseScope, parseDataUseScopeJson } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { retrievalEligibilityPredicate } from '../../modules/context/retrieval-eligibility-sql.js';
import { contextCacheBinding } from './context-cache-binding.js';
import { readEvaluationQuery } from './context-query-binding-repository.js';

/** A replay is a new delivery: recheck current owners before reading the frozen text. */
export function readFrozenContextPack(
  db: SqliteDatabase,
  input: { readonly runId: string; readonly nativeTurnId: string; readonly packIdentity: string },
  nowMs: number,
): ContextPackSnapshot | null {
  const row = db.get<{
    pack_id: string;
    pack_identity: string;
    request_identity: string;
    rendered_content: string;
    truncated: number;
    agent_registration_id: string;
    context_permission_generation: number;
    query_binding_json: string | null;
    policy_payload_digest: string | null;
  }>(
    `SELECT pack.pack_id, pack.pack_identity, pack.request_identity, pack.rendered_content,
            pack.truncated, pack.agent_registration_id, pack.context_permission_generation, frame.query_binding_json, run.policy_payload_digest
     FROM ct_context_packs AS pack
     JOIN ct_context_retrieval_traces AS trace ON trace.pack_id = pack.pack_id
     JOIN cg_owner_state AS owner ON owner.owner_id = 1
     JOIN dl_data_use_generations AS permission ON permission.use_kind = 'CONTEXT_DELIVERY'
     LEFT JOIN ct_context_selection_frames AS frame ON frame.pack_id = pack.pack_id
     LEFT JOIN ar_run_coordination_records AS run ON run.run_id = pack.run_id
     WHERE pack.run_id = ? AND pack.native_turn_id = ? AND pack.pack_identity = ?
       AND pack.invalidated_at_ms IS NULL AND pack.legacy = 0 AND pack.expires_at_ms > ?
       AND pack.renderer_version = ? AND pack.cognition_watermark = owner.watermark
       AND trace.context_watermark = owner.context_watermark
       AND pack.context_permission_generation = permission.current_generation`,
    input.runId,
    input.nativeTurnId,
    input.packIdentity,
    nowMs,
    CONTEXT_RENDERER_VERSION,
  );
  if (row === undefined) return null;
  const identity = readContextRequestIdentity(row.request_identity);
  if (identity?.dependencyDigest !== contextCacheBinding(db)) return null;
  const grantScope = exactDataUseScope({ agent: row.agent_registration_id });
  const grants = db.all<{ scope_json: string }>(
    `SELECT scope_json FROM dl_data_use_grants WHERE use_kind = 'CONTEXT_DELIVERY' AND state = 'granted'
       AND user_id = (SELECT user_id FROM uc_users LIMIT 1)`,
  );
  if (!grants.some((grant) => dataUseGrantCovers('CONTEXT_DELIVERY', parseDataUseScopeJson(grant.scope_json), grantScope))) return null;
  if (row.query_binding_json !== null && (JSON.parse(row.query_binding_json) as { kind?: string }).kind === 'EXACT_SOURCE') {
    const query = readEvaluationQuery(db, row.pack_id, nowMs);
    if (query === null || contextQueryDigest(query.taskText, query.cwd) !== identity.queryDigest) return null;
  }
  const ineligible = db.get(
    `SELECT item.cognitive_revision_id FROM ct_context_pack_items AS item
     LEFT JOIN cg_cognitions AS cognition ON cognition.cognition_id = item.cognition_id
     LEFT JOIN cg_revisions AS revision ON revision.cognitive_revision_id = item.cognitive_revision_id
     LEFT JOIN cg_delivery_exceptions AS exception ON exception.cognition_id = item.cognition_id
       AND exception.agent_registration_id = ?
     WHERE item.pack_id = ? AND (revision.cognitive_revision_id IS NULL OR NOT (${retrievalEligibilityPredicate(true)})) LIMIT 1`,
    row.agent_registration_id,
    row.pack_id,
    nowMs,
    nowMs,
  );
  if (ineligible !== undefined) return null;
  return {
    packIdentity: row.pack_identity,
    content: row.rendered_content,
    truncated: row.truncated === 1,
    ...(row.policy_payload_digest === null ? {} : { policyPayloadDigest: row.policy_payload_digest }),
  };
}
