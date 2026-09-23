import {
  ExternalEvidenceSearchAttemptSchema,
  ExternalEvidenceSearchOperationSchema,
  type ExternalEvidenceAttemptState,
  type ExternalEvidenceSearchAttempt,
  type ExternalEvidenceSearchOperation,
  type ExternalEvidenceSearchOperationState,
} from '../../modules/source-evidence/external-evidence-search.js';

export interface OperationRow {
  operation_id: string;
  trigger_kind: 'USER_REQUEST' | 'AUTOMATIC_CHECKPOINT';
  status: ExternalEvidenceSearchOperationState;
  gap_id: string;
  gap_generation: number;
  judgment_revision_id: string;
  checkpoint_id: string;
  initial_plan_id: string;
  initial_plan_digest: string;
  current_plan_id: string;
  current_plan_digest: string;
  current_plan_generation: number;
  round_cursor: number;
  causal_root_ref: string;
  auto_search_depth: number;
  profile_id: string;
  profile_generation: number;
  destination_fingerprint: string;
  credential_ref: string;
  credential_slot_ordinal: number;
  quota_pool_ref: string;
  authorization_id: string;
  authorization_generation: number;
  search_permission_id: string;
  fetch_permission_id: string;
  data_permission_generation: number;
  deletion_generation: number;
  restore_epoch: number;
  send_intent_count: number;
  metadata_result_count: number;
  fetch_count: number;
  readable_source_count: number;
  reserved_search_requests: number;
  reserved_search_credits: number;
  reserved_fetch_requests: number;
  reserved_fetch_bytes: number;
  reserved_cost_microusd: number;
  maximum_fetch_bytes: number;
  budget_day_key: string;
  budget_month_key: string;
  budget_settled_attempt_seq: number;
  result_set_digest: string | null;
  terminal_reason: string | null;
  wait_reason: 'PROVIDER_RATE_LIMITED' | 'ALL_QUOTA_POOLS_EXHAUSTED' | 'PRODUCT_BUDGET_EXHAUSTED' | null;
  claim_token: string | null;
  lease_until_ms: number | null;
  generation: number;
  created_at_ms: number;
  updated_at_ms: number;
  user_id: string;
}

export interface AttemptRow {
  attempt_id: string;
  operation_id: string;
  attempt_kind: 'SEARCH' | 'FETCH';
  round_ordinal: number;
  result_id: string | null;
  request_identity: string;
  state: ExternalEvidenceAttemptState;
  request_digest: string;
  destination_json: string;
  input_snapshot_json: string | null;
  accepted_input_cut_json: string | null;
  credential_slot_ordinal: number | null;
  quota_pool_ref: string | null;
  reserved_credits: number;
  reserved_bytes: number;
  actual_credits: number | null;
  actual_bytes: number | null;
  known_cost_microusd: number | null;
  response_status: number | null;
  response_digest: string | null;
  error_code: string | null;
  created_at_ms: number;
  intent_at_ms: number | null;
  sent_at_ms: number | null;
  settled_at_ms: number | null;
}

export interface ResultRow {
  result_id: string;
  operation_id: string;
  round_ordinal: number;
  result_ordinal: number;
  title: string;
  canonical_url: string;
  published_at_ms: number | null;
  provider_score: number | null;
  metadata_digest: string;
  provenance_group_key: string;
  fetch_state: 'NOT_ATTEMPTED' | 'FETCHED' | 'REJECTED' | 'FAILED';
  rejection_reason: string | null;
  created_at_ms: number;
}

export function decodeOperation(row: OperationRow): ExternalEvidenceSearchOperation {
  return ExternalEvidenceSearchOperationSchema.parse({
    operationId: row.operation_id,
    triggerKind: row.trigger_kind,
    status: row.status,
    gapId: row.gap_id,
    gapGeneration: row.gap_generation,
    judgmentRevisionId: row.judgment_revision_id,
    checkpointId: row.checkpoint_id,
    initialPlanId: row.initial_plan_id,
    initialPlanDigest: row.initial_plan_digest,
    currentPlanId: row.current_plan_id,
    currentPlanDigest: row.current_plan_digest,
    currentPlanGeneration: row.current_plan_generation,
    roundCursor: row.round_cursor,
    causalRootRef: row.causal_root_ref,
    autoSearchDepth: row.auto_search_depth,
    profileId: row.profile_id,
    profileGeneration: row.profile_generation,
    destinationFingerprint: row.destination_fingerprint,
    credentialSlotOrdinal: row.credential_slot_ordinal,
    quotaPoolRef: row.quota_pool_ref,
    authorizationId: row.authorization_id,
    authorizationGeneration: row.authorization_generation,
    searchPermissionId: row.search_permission_id,
    fetchPermissionId: row.fetch_permission_id,
    dataPermissionGeneration: row.data_permission_generation,
    deletionGeneration: row.deletion_generation,
    restoreEpoch: row.restore_epoch,
    sendIntentCount: row.send_intent_count,
    metadataResultCount: row.metadata_result_count,
    fetchCount: row.fetch_count,
    readableSourceCount: row.readable_source_count,
    resultSetDigest: row.result_set_digest,
    terminalReason: row.terminal_reason,
    waitReason: row.wait_reason,
    generation: row.generation,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  });
}

export function decodeAttempt(row: AttemptRow): ExternalEvidenceSearchAttempt {
  return ExternalEvidenceSearchAttemptSchema.parse({
    attemptId: row.attempt_id,
    operationId: row.operation_id,
    attemptKind: row.attempt_kind,
    roundOrdinal: row.round_ordinal,
    resultId: row.result_id,
    requestIdentity: row.request_identity,
    state: row.state,
    requestDigest: row.request_digest,
    destination: JSON.parse(row.destination_json),
    inputSnapshot: row.input_snapshot_json === null ? null : JSON.parse(row.input_snapshot_json),
    acceptedInputCut: row.accepted_input_cut_json === null ? null : JSON.parse(row.accepted_input_cut_json),
    credentialSlotOrdinal: row.credential_slot_ordinal,
    quotaPoolRef: row.quota_pool_ref,
    reservedCredits: row.reserved_credits,
    reservedBytes: row.reserved_bytes,
    actualCredits: row.actual_credits,
    actualBytes: row.actual_bytes,
    knownCostMicrousd: row.known_cost_microusd,
    responseStatus: row.response_status,
    responseDigest: row.response_digest,
    errorCode: row.error_code,
    createdAtMs: row.created_at_ms,
    intentAtMs: row.intent_at_ms,
    sentAtMs: row.sent_at_ms,
    settledAtMs: row.settled_at_ms,
  });
}
