import { AgentConnectorNativeEventSchema } from '@sapilume/contracts/agent-connector-contract';
import { SourceHookConversationCutSchema } from '../../modules/source-evidence/source-hook-conversation-cut-contract.js';
import {
  ConversationOriginSchema,
  type EvidenceRecord,
  EvidenceRecordSchema,
  type EvidenceSpanJoin,
  EvidenceSpanJoinSchema,
  type EvidenceSpanRecord,
  EvidenceSpanRecordSchema,
  type FileImportReceipt,
  FileImportReceiptSchema,
  type SourceConnectorInboxRecord,
  type SourceConnectorTurnRecord,
  type SourceFolderRecord,
  SourceFolderRecordSchema,
  type SourceOrganizationRecord,
  SourceOrganizationRecordSchema,
  type SourceRecord,
  SourceRecordSchema,
  type SourceRevisionRecord,
  SourceRevisionRecordSchema,
} from '../../modules/source-evidence/source-evidence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import type { ConnectorLiveTurnFacts } from '../../modules/source-evidence/source-evidence-persistence-contract.js';

export type ConnectorLiveTurnRow = Omit<ConnectorLiveTurnFacts, 'liveObservationHasGap'> & {
  liveObservationHasGap: number | null;
  nativeEventJson?: string | null;
};

export function connectorLiveTurnFromRow(row: ConnectorLiveTurnRow): ConnectorLiveTurnFacts {
  const { nativeEventJson, ...facts } = row;
  return {
    ...facts,
    nativeEvent: nativeEventJson == null ? null : AgentConnectorNativeEventSchema.parse(JSON.parse(nativeEventJson)),
    liveObservationHasGap: row.liveObservationHasGap === null ? null : row.liveObservationHasGap === 1,
  };
}

export interface SourceRow {
  source_id: string;
  user_id: string;
  source_kind: string;
  stable_origin_key: Buffer;
  origin_agent_id: string | null;
  connector_installation_id: string | null;
  native_session_id: string | null;
  source_generation: number;
  conversation_capture_generation: number;
  lifecycle_state: string;
  created_at_ms: number;
}

export interface RevisionRow {
  source_revision_id: string;
  source_id: string;
  parent_source_revision_id: string | null;
  revision_seq: number;
  revision_kind: string;
  completeness: string;
  origin: string;
  content_id: string | null;
  cwd_hint: string | null;
  native_turn_id: string | null;
  permission_generation_observed: number;
  deletion_generation_observed: number;
  occurred_at_ms: number | null;
  captured_at_ms: number | null;
  committed_at_ms: number;
}

export interface EvidenceRow {
  evidence_id: string;
  source_revision_id: string;
  role: string;
  fragment_ordinal: number;
  agent_registration_id: string | null;
  created_at_ms: number;
}

export interface SpanRow {
  evidence_span_id: string;
  evidence_id: string;
  start_utf8_byte: number;
  end_utf8_byte: number;
  quote_sha256: string;
  line_start: number | null;
  line_end: number | null;
  created_at_ms: number;
}

export interface SpanJoinRow extends SpanRow, EvidenceRow, RevisionRow {
  lifecycle_state: string;
  source_kind: string;
}

export interface ImportRow {
  import_request_id: string;
  user_id: string;
  source_id: string;
  source_revision_id: string;
  expected_source_revision_id: string | null;
  evidence_id: string;
  primary_evidence_span_id: string;
  file_origin_id: string;
  import_mode: string;
  original_sha256: string | null;
  canonical_sha256: string | null;
  distillation_operation_id: string | null;
  terminal_result: string | null;
  created_at_ms: number;
  completed_at_ms: number | null;
  source_deleted_at_ms: number | null;
}

export interface SourceOrganizationRow {
  source_id: string;
  display_name: string | null;
  folder_id: string | null;
  observed_path_hint: string | null;
  organization_revision: number;
  updated_at_ms: number;
}

export interface SourceFolderRow {
  folder_id: string;
  parent_folder_id: string | null;
  display_name: string;
  folder_revision: number;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface ConnectorInboxRow {
  capture_source_id: string;
  live_observed_at_ms: number | null;
  history_range_id: string | null;
  history_range_fidelity: SourceConnectorTurnRecord['historyRangeFidelity'];
  acceptance_seq: number;
  inbox_id: string;
  connector_turn_id: string;
  bridge_request_id: string;
  agent_registration_id: string;
  connector_installation_id: string;
  native_session_id: string;
  native_turn_id: string;
  event_kind: string;
  native_event_json: string | null;
  agent_session_generation_observed: number;
  permission_generation_observed: number;
  deletion_generation_observed: number;
  stop_cycle: number | null;
  stop_hook_active: number | null;
  native_cursor: string | null;
  continuity_gap_code: string | null;
  continuity_gap_after_cursor: string | null;
  origin: string;
  payload_sha256: string;
  payload: Buffer | null;
  cwd_hint: string | null;
  occurred_at_ms: number | null;
  captured_at_ms: number;
  source_revision_id: string | null;
  received_at_ms: number;
  status: string;
  retry_count: number;
  due_at_ms: number;
  last_error_code: string | null;
  claim_token: string | null;
  claimed_at_ms: number | null;
  lease_until_ms: number | null;
}

export interface ConnectorTurnRow {
  capture_source_id: string;
  live_observed_at_ms: number | null;
  history_range_id: string | null;
  history_range_fidelity: SourceConnectorTurnRecord['historyRangeFidelity'];
  connector_turn_id: string;
  inbox_id: string | null;
  agent_registration_id: string;
  connector_installation_id: string;
  native_session_id: string;
  native_turn_id: string;
  event_kind: string;
  native_event_json: string | null;
  agent_session_generation_observed: number;
  permission_generation_observed: number;
  deletion_generation_observed: number;
  stop_cycle: number | null;
  stop_hook_active: number | null;
  native_cursor: string | null;
  continuity_gap_code: string | null;
  continuity_gap_after_cursor: string | null;
  origin: string;
  payload_sha256: string;
  cwd_hint: string | null;
  occurred_at_ms: number | null;
  captured_at_ms: number;
  source_revision_id: string | null;
}

export function sourceFromRow(row: SourceRow | undefined): SourceRecord | null {
  if (row === undefined) return null;
  const parsed = SourceRecordSchema.safeParse({
    sourceId: row.source_id,
    userId: row.user_id,
    sourceKind: row.source_kind,
    stableOriginKey: row.stable_origin_key,
    originAgentId: row.origin_agent_id,
    connectorInstallationId: row.connector_installation_id,
    nativeSessionId: row.native_session_id,
    sourceGeneration: row.source_generation,
    conversationCaptureGeneration: row.conversation_capture_generation,
    lifecycleState: row.lifecycle_state,
    createdAtMs: row.created_at_ms,
  });
  if (!parsed.success) throw new SourceEvidenceStateCorrupt();
  return parsed.data;
}

export function sourceOrganizationFromRow(row: SourceOrganizationRow | undefined): SourceOrganizationRecord | null {
  if (row === undefined) return null;
  const parsed = SourceOrganizationRecordSchema.safeParse({
    sourceId: row.source_id,
    displayName: row.display_name,
    folderId: row.folder_id,
    observedPathHint: row.observed_path_hint,
    organizationRevision: row.organization_revision,
    updatedAtMs: row.updated_at_ms,
  });
  if (!parsed.success) throw new SourceEvidenceStateCorrupt();
  return parsed.data;
}

export function sourceFolderFromRow(row: SourceFolderRow | undefined): SourceFolderRecord | null {
  if (row === undefined) return null;
  const parsed = SourceFolderRecordSchema.safeParse({
    folderId: row.folder_id,
    parentFolderId: row.parent_folder_id,
    displayName: row.display_name,
    folderRevision: row.folder_revision,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  });
  if (!parsed.success) throw new SourceEvidenceStateCorrupt();
  return parsed.data;
}

export function revisionFromRow(row: RevisionRow | undefined): SourceRevisionRecord | null {
  return row === undefined ? null : requireRevisionRow(row);
}

export function originFromRow(value: string): import('../../modules/source-evidence/source-evidence-contract.js').ConversationOrigin {
  const parsed = ConversationOriginSchema.safeParse(value);
  if (!parsed.success) throw new SourceEvidenceStateCorrupt();
  return parsed.data;
}

export function requireRevisionRow(row: RevisionRow): SourceRevisionRecord {
  const parsed = SourceRevisionRecordSchema.safeParse({
    sourceRevisionId: row.source_revision_id,
    sourceId: row.source_id,
    parentSourceRevisionId: row.parent_source_revision_id,
    revisionSeq: row.revision_seq,
    revisionKind: row.revision_kind,
    completeness: row.completeness,
    origin: row.origin,
    contentId: row.content_id,
    cwdHint: row.cwd_hint,
    nativeTurnId: row.native_turn_id,
    permissionGeneration: row.permission_generation_observed,
    deletionGenerationObserved: row.deletion_generation_observed,
    occurredAtMs: row.occurred_at_ms,
    capturedAtMs: row.captured_at_ms,
    committedAtMs: row.committed_at_ms,
  });
  if (!parsed.success) throw new SourceEvidenceStateCorrupt();
  return parsed.data;
}

export function evidenceFromRow(row: EvidenceRow | undefined): EvidenceRecord | null {
  if (row === undefined) return null;
  const parsed = EvidenceRecordSchema.safeParse({
    evidenceId: row.evidence_id,
    sourceRevisionId: row.source_revision_id,
    role: row.role,
    fragmentOrdinal: row.fragment_ordinal,
    agentRegistrationId: row.agent_registration_id,
    createdAtMs: row.created_at_ms,
  });
  if (!parsed.success) throw new SourceEvidenceStateCorrupt();
  return parsed.data;
}

export function requireSpanRow(row: SpanRow | undefined): EvidenceSpanRecord {
  const parsed = EvidenceSpanRecordSchema.safeParse(
    row === undefined
      ? null
      : {
          evidenceSpanId: row.evidence_span_id,
          evidenceId: row.evidence_id,
          startUtf8Byte: row.start_utf8_byte,
          endUtf8Byte: row.end_utf8_byte,
          quoteSha256: row.quote_sha256,
          lineStart: row.line_start,
          lineEnd: row.line_end,
          createdAtMs: row.created_at_ms,
        },
  );
  if (!parsed.success) throw new SourceEvidenceStateCorrupt();
  return parsed.data;
}

export function requireSpanJoinRow(row: SpanJoinRow): EvidenceSpanJoin {
  const revision = requireRevisionRow(row);
  const parsed = EvidenceSpanJoinSchema.safeParse({
    evidenceSpanId: row.evidence_span_id,
    evidenceId: row.evidence_id,
    sourceRevisionId: revision.sourceRevisionId,
    sourceId: revision.sourceId,
    sourceKind: row.source_kind,
    revisionSeq: revision.revisionSeq,
    fragmentOrdinal: row.fragment_ordinal,
    role: row.role,
    contentId: revision.contentId,
    lifecycleState: row.lifecycle_state,
    occurredAtMs: revision.occurredAtMs,
    capturedAtMs: revision.capturedAtMs,
    committedAtMs: revision.committedAtMs,
    startUtf8Byte: row.start_utf8_byte,
    endUtf8Byte: row.end_utf8_byte,
    quoteSha256: row.quote_sha256,
    lineStart: row.line_start,
    lineEnd: row.line_end,
  });
  if (!parsed.success) throw new SourceEvidenceStateCorrupt();
  return parsed.data;
}

export function importReceiptFromRow(row: ImportRow | undefined): FileImportReceipt | null {
  if (row === undefined) return null;
  const parsed = FileImportReceiptSchema.safeParse({
    importRequestId: row.import_request_id,
    userId: row.user_id,
    sourceId: row.source_id,
    sourceRevisionId: row.source_revision_id,
    expectedSourceRevisionId: row.expected_source_revision_id,
    evidenceId: row.evidence_id,
    primaryEvidenceSpanId: row.primary_evidence_span_id,
    fileOriginId: row.file_origin_id,
    mode: row.import_mode,
    originalSha256: row.original_sha256 === null ? null : `sha256:${row.original_sha256}`,
    canonicalSha256: row.canonical_sha256 === null ? null : `sha256:${row.canonical_sha256}`,
    distillationOperationId: row.distillation_operation_id,
    terminalResult: row.terminal_result,
    createdAtMs: row.created_at_ms,
    completedAtMs: row.completed_at_ms,
    sourceDeletedAtMs: row.source_deleted_at_ms,
  });
  if (!parsed.success) throw new SourceEvidenceStateCorrupt();
  return parsed.data;
}

export function connectorInboxFromRow(row: ConnectorInboxRow | undefined): SourceConnectorInboxRecord | null {
  if (row === undefined) return null;
  const eventKind = row.event_kind;
  const status = row.status;
  const terminal = ['committed', 'discarded', 'failed'].includes(status);
  if (
    !Number.isSafeInteger(row.acceptance_seq) ||
    row.acceptance_seq < 1 ||
    (eventKind !== 'USER_PROMPT_SUBMITTED' && eventKind !== 'ASSISTANT_STOP_OBSERVED') ||
    !['accepted', 'running', 'retry_wait', 'committed', 'discarded', 'failed'].includes(status) ||
    (row.payload === null) !== terminal
  ) {
    throw new SourceEvidenceStateCorrupt();
  }
  return {
    acceptanceSeq: row.acceptance_seq,
    inboxId: row.inbox_id,
    connectorTurnId: row.connector_turn_id,
    captureSourceId: row.capture_source_id,
    bridgeRequestId: row.bridge_request_id,
    agentRegistrationId: row.agent_registration_id,
    connectorInstallationId: row.connector_installation_id,
    nativeSessionId: row.native_session_id,
    nativeTurnId: row.native_turn_id,
    eventKind,
    nativeEvent: row.native_event_json == null ? null : AgentConnectorNativeEventSchema.parse(JSON.parse(row.native_event_json)),
    agentSessionGeneration: row.agent_session_generation_observed,
    permissionGeneration: row.permission_generation_observed,
    deletionGenerationObserved: row.deletion_generation_observed,
    stopCycle: row.stop_cycle,
    stopHookActive: row.stop_hook_active === null ? null : row.stop_hook_active === 1,
    origin: originFromRow(row.origin),
    historyRangeId: row.history_range_id,
    historyRangeFidelity: row.history_range_fidelity,
    liveObservedAtMs: row.live_observed_at_ms,
    nativeCursor: row.native_cursor,
    continuityGap: row.continuity_gap_code === null ? null : { code: row.continuity_gap_code, afterCursor: row.continuity_gap_after_cursor },
    payloadSha256: `sha256:${row.payload_sha256}`,
    payload: row.payload?.toString('utf8') ?? null,
    cwdHint: row.cwd_hint,
    occurredAtMs: row.occurred_at_ms,
    capturedAtMs: row.captured_at_ms,
    receivedAtMs: row.received_at_ms,
    status: status as SourceConnectorInboxRecord['status'],
    sourceRevisionId: row.source_revision_id,
    retryCount: row.retry_count,
    dueAtMs: row.due_at_ms,
    lastErrorCode: row.last_error_code,
    claimToken: row.claim_token,
    claimedAtMs: row.claimed_at_ms,
    leaseUntilMs: row.lease_until_ms,
  };
}

export function connectorTurnFromRow(row: ConnectorTurnRow | undefined): SourceConnectorTurnRecord | null {
  if (row === undefined) return null;
  const eventKind = row.event_kind;
  if (eventKind !== 'USER_PROMPT_SUBMITTED' && eventKind !== 'ASSISTANT_STOP_OBSERVED') {
    throw new SourceEvidenceStateCorrupt();
  }
  return {
    connectorTurnId: row.connector_turn_id,
    captureSourceId: row.capture_source_id,
    inboxId: row.inbox_id,
    agentRegistrationId: row.agent_registration_id,
    connectorInstallationId: row.connector_installation_id,
    nativeSessionId: row.native_session_id,
    nativeTurnId: row.native_turn_id,
    eventKind,
    nativeEvent: row.native_event_json == null ? null : AgentConnectorNativeEventSchema.parse(JSON.parse(row.native_event_json)),
    agentSessionGeneration: row.agent_session_generation_observed,
    permissionGeneration: row.permission_generation_observed,
    deletionGenerationObserved: row.deletion_generation_observed,
    stopCycle: row.stop_cycle,
    stopHookActive: row.stop_hook_active === null ? null : row.stop_hook_active === 1,
    origin: originFromRow(row.origin),
    historyRangeId: row.history_range_id,
    historyRangeFidelity: row.history_range_fidelity,
    liveObservedAtMs: row.live_observed_at_ms,
    nativeCursor: row.native_cursor,
    continuityGap: row.continuity_gap_code === null ? null : { code: row.continuity_gap_code, afterCursor: row.continuity_gap_after_cursor },
    payloadSha256: `sha256:${row.payload_sha256}`,
    cwdHint: row.cwd_hint,
    occurredAtMs: row.occurred_at_ms,
    capturedAtMs: row.captured_at_ms,
    sourceRevisionId: row.source_revision_id,
  };
}

export function hookCutFromRow(value: string | null) {
  if (value === null) return null;
  try {
    return SourceHookConversationCutSchema.parse(JSON.parse(value));
  } catch {
    throw new SourceEvidenceStateCorrupt();
  }
}
