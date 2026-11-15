import {
  ContextDeliveryResultSchema,
  ContextExposureRecordSchema,
  type ContextDeliveryResult,
  type ContextExposureRecord,
  RunCoordinationRecordSchema,
  type RunCoordinationRecord,
} from '../../modules/agent-runtime/agent-runtime-contract.js';
import { AgentRuntimeStateCorrupt } from '../../modules/agent-runtime/agent-runtime-errors.js';
import type { SqliteDatabase } from './database.js';

export const RUN_COLUMNS = `SELECT run_id, run_key, turn_id, restore_epoch, revision, fidelity,
  agent_registration_id, connector_installation_id, agent_session_generation,
  native_session_id, native_turn_id, initial_context_eligible,
  context_permission_generation, deletion_generation_observed, conversation_capture_generation,
  refresh_limit, context_config_revision, context_timeout_ms, context_max_items, context_max_chars,
  policy_candidate_id, policy_evaluation_id, policy_validity_generation,
  policy_payload_digest, policy_expires_at_ms, model_switch_revision,
  observability, state, stop_observed_at_ms, close_reason, run_stop_result,
  end_command_id, dismissed_reasons,
  created_at_ms, last_observed_at_ms, closed_at_ms`;

export interface RunRow {
  run_id: string;
  run_key: string;
  turn_id: string;
  restore_epoch: number;
  revision: number;
  fidelity: string;
  agent_registration_id: string;
  connector_installation_id: string;
  agent_session_generation: number;
  native_session_id: string;
  native_turn_id: string;
  initial_context_eligible: number;
  context_permission_generation: number;
  deletion_generation_observed: number;
  conversation_capture_generation: number;
  refresh_limit: number;
  context_config_revision: number;
  context_timeout_ms: number;
  context_max_items: number;
  context_max_chars: number;
  policy_candidate_id: string | null;
  policy_evaluation_id: string | null;
  policy_validity_generation: number | null;
  policy_payload_digest: string | null;
  policy_expires_at_ms: number | null;
  model_switch_revision: number;
  observability: string;
  state: string;
  stop_observed_at_ms: number | null;
  close_reason: string | null;
  run_stop_result: string | null;
  end_command_id: string | null;
  dismissed_reasons: string;
  created_at_ms: number;
  last_observed_at_ms: number;
  closed_at_ms: number | null;
}

export function parseRunRow(row: RunRow): RunCoordinationRecord {
  let dismissedReasons: unknown;
  try {
    dismissedReasons = JSON.parse(row.dismissed_reasons);
  } catch {
    throw new AgentRuntimeStateCorrupt();
  }
  const parsed = RunCoordinationRecordSchema.safeParse({
    runId: row.run_id,
    runKey: row.run_key,
    turnId: row.turn_id,
    restoreEpoch: row.restore_epoch,
    revision: row.revision,
    fidelity: row.fidelity,
    agentRegistrationId: row.agent_registration_id,
    connectorInstallationId: row.connector_installation_id,
    agentSessionGeneration: row.agent_session_generation,
    nativeSessionId: row.native_session_id,
    nativeTurnId: row.native_turn_id,
    initialContextEligible: row.initial_context_eligible === 1,
    contextPermissionGeneration: row.context_permission_generation,
    deletionGenerationObserved: row.deletion_generation_observed,
    conversationCaptureGeneration: row.conversation_capture_generation,
    refreshLimit: row.refresh_limit,
    contextConfigRevision: row.context_config_revision,
    contextTimeoutMs: row.context_timeout_ms,
    contextMaxItems: row.context_max_items,
    contextMaxChars: row.context_max_chars,
    policyCandidateId: row.policy_candidate_id,
    policyEvaluationId: row.policy_evaluation_id,
    policyValidityGeneration: row.policy_validity_generation,
    policyPayloadDigest: row.policy_payload_digest,
    policyExpiresAtMs: row.policy_expires_at_ms,
    modelSwitchRevision: row.model_switch_revision,
    observability: row.observability,
    state: row.state,
    stopObservedAtMs: row.stop_observed_at_ms,
    closeReason: row.close_reason,
    runStopResult: row.run_stop_result,
    endCommandId: row.end_command_id,
    dismissedReasons,
    createdAtMs: row.created_at_ms,
    lastObservedAtMs: row.last_observed_at_ms,
    closedAtMs: row.closed_at_ms,
  });
  if (!parsed.success) throw new AgentRuntimeStateCorrupt();
  return parsed.data;
}

export const EXPOSURE_COLUMNS = `exposure_id, run_id, request_id, attempt_no, request_kind, status,
  outcome, detail_code, context_pack_identity, duration_ms, handoff, created_at_ms, settled_at_ms`;

export interface ExposureRow {
  exposure_id: string;
  run_id: string;
  request_id: string;
  attempt_no: number;
  request_kind: string;
  status: string;
  outcome: string | null;
  detail_code: string | null;
  context_pack_identity: string | null;
  duration_ms: number | null;
  handoff: string;
  created_at_ms: number;
  settled_at_ms: number | null;
}

export function parseExposureRow(row: ExposureRow): ContextExposureRecord {
  return ContextExposureRecordSchema.parse({
    exposureId: row.exposure_id,
    runId: row.run_id,
    requestId: row.request_id,
    attemptNo: row.attempt_no,
    requestKind: row.request_kind,
    status: row.status,
    outcome: row.outcome,
    detailCode: row.detail_code,
    contextPackIdentity: row.context_pack_identity,
    durationMs: row.duration_ms,
    handoff: row.handoff,
    createdAtMs: row.created_at_ms,
    settledAtMs: row.settled_at_ms,
  });
}

export function readExposureAuthorization(db: SqliteDatabase, exposureId: string) {
  const row = db.get<{
    context_permission_generation: number;
    deletion_generation_observed: number;
    conversation_capture_generation: number;
    agent_session_generation: number;
  }>(
    `SELECT context_permission_generation, deletion_generation_observed, conversation_capture_generation, agent_session_generation
     FROM ar_context_delivery_results WHERE exposure_id = ?`,
    exposureId,
  );
  if (row === undefined) return null;
  const snapshot = {
    contextPermissionGeneration: row.context_permission_generation,
    deletionGenerationObserved: row.deletion_generation_observed,
    conversationCaptureGeneration: row.conversation_capture_generation,
    agentSessionGeneration: row.agent_session_generation,
  };
  if (
    !Number.isSafeInteger(snapshot.conversationCaptureGeneration) ||
    snapshot.conversationCaptureGeneration < 0 ||
    !Number.isSafeInteger(snapshot.contextPermissionGeneration) ||
    snapshot.contextPermissionGeneration < 0 ||
    !Number.isSafeInteger(snapshot.deletionGenerationObserved) ||
    snapshot.deletionGenerationObserved < 0 ||
    !Number.isSafeInteger(snapshot.agentSessionGeneration) ||
    snapshot.agentSessionGeneration < 1
  ) {
    throw new AgentRuntimeStateCorrupt();
  }
  return snapshot;
}

export function parseDeliveryResult(value: unknown): ContextDeliveryResult {
  const parsed = ContextDeliveryResultSchema.safeParse(value);
  if (!parsed.success) throw new AgentRuntimeStateCorrupt();
  return parsed.data;
}
