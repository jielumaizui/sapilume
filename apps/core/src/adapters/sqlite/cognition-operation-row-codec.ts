import { z } from 'zod';
import {
  CognitionChannelSchema,
  CognitionCommandKindSchema,
  CognitionOperationStateSchema,
  CognitionOperationKindSchema,
  CognitionTargetHintSchema,
  cognitionHookTargetAllowed,
  CognitionTriggerKindSchema,
  ExplicitCommandResultSchema,
  CognitionStateCorrupt,
  CognitionModelPurposeSchema,
  type CognitionTargetSpanRef,
} from '../../modules/cognition/cognition-contract.js';
import type { CognitionCommandRecord, CognitionOperationRecord } from '../../modules/cognition/cognition-persistence-contract.js';
import { DataUseScopeSchema } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { ModelInputPermissionSchema } from '../../modules/data-lifecycle/model-input-permission.js';

const TargetSpanRefSchema = z
  .object({
    evidenceSpanId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    sourceId: z.string().min(1),
  })
  .strict();

const TargetSpanRefsSchema = z.array(TargetSpanRefSchema);

const PermissionSnapshotSchema = z.union([
  z
    .object({
      contractVersion: z.union([z.literal(2), z.literal(3)]),
      inputPermissions: z.array(ModelInputPermissionSchema).min(1).max(256).optional(),
      permissionId: z.string().min(1),
      permissionGeneration: z.number().int().min(1),
      permissionScope: DataUseScopeSchema,
      modelRole: z.literal('LLM'),
      modelPurpose: CognitionModelPurposeSchema,
      providerId: z.string().min(1),
      profileGeneration: z.number().int().min(1),
      processingLocation: z.literal('REMOTE'),
      destinationFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      capabilityFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    })
    .strict()
    .refine((snapshot) => (snapshot.contractVersion === 3) === (snapshot.inputPermissions !== undefined)),
  z
    .object({
      generation: z.number().int().min(1),
      matchedPermissionIds: z.array(z.string().min(1)),
      providerId: z.string().min(1),
      profileGeneration: z.number().int().min(1),
      processingLocation: z.literal('REMOTE'),
      destinationFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      capabilityFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    })
    .strict(),
  z
    .object({
      generation: z.number().int().min(1),
      matchedPermissionIds: z.array(z.string().min(1)),
      providerId: z.string().min(1),
      profileGeneration: z.number().int().min(1),
      processingLocation: z.literal('LOCAL'),
    })
    .strict(),
]);

const WindowPlanSchema = z
  .object({
    episodeId: z.string().min(1).nullable(),
    coveredThroughSeq: z.number().int().nonnegative(),
    partialThroughOrdinal: z.number().int().nonnegative(),
    boundaryCloseAllowed: z.boolean(),
    lastTurnSourceId: z.string().min(1).nullable(),
    startSeq: z.number().int().nonnegative(),
    endSeq: z.number().int().nonnegative(),
    failureScanThroughSeq: z.number().int().nonnegative(),
    failureSourceRevisionRefs: z.array(z.string().min(1)),
  })
  .strict();

const ModelPreparationSchema = z
  .object({
    profileId: z.string().min(1),
    profileGeneration: z.number().int().min(1),
    destinationFingerprint: z.string().min(1),
    capabilityFingerprint: z.string().min(1),
    targetSpanIds: z.array(z.string().min(1)),
    contextSpanIds: z.array(z.string().min(1)),
    candidateRevisionIds: z.array(z.string().min(1)),
    referenceTimeMs: z.number().int(),
    inputBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
    attemptLimit: z.number().int().min(1).max(3),
    repairLimit: z.number().int().min(0).max(1),
  })
  .strict();

const OperationRecordSchema = z
  .object({
    operationId: z.string().min(1),
    operationKind: CognitionOperationKindSchema,
    modelPurpose: CognitionModelPurposeSchema,
    triggerId: z.string().min(1),
    state: CognitionOperationStateSchema,
    inputDigest: z.string().min(1),
    permissionSnapshot: PermissionSnapshotSchema.nullable(),
    policyEvaluationId: z.string().min(1).nullable(),
    policyCandidateId: z.string().min(1).nullable(),
    policyValidityGeneration: z.number().int().min(1).nullable(),
    policyPayloadDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    guidanceAssetId: z.string().min(1).nullable(),
    userMaxRounds: z.number().int().min(1).max(3).nullable(),
    effectiveMaxRounds: z.number().int().min(1).max(3).nullable(),
    modelPreparation: ModelPreparationSchema.nullable(),
    interpretationRounds: z.number().int().nonnegative(),
    retryCount: z.number().int().nonnegative(),
    nextRunAtMs: z.number().int().nullable(),
    waitingDeadlineMs: z.number().int().nullable(),
    lastErrorCode: z.string().min(1).nullable(),
    claimToken: z.string().min(1).nullable(),
    claimedAtMs: z.number().int().nullable(),
    leaseUntilMs: z.number().int().nullable(),
    resultRevisionId: z.string().min(1).nullable(),
    failureCode: z.string().min(1).nullable(),
    createdAtMs: z.number().int(),
    updatedAtMs: z.number().int(),
    terminalAtMs: z.number().int().nullable(),
    terminalSeq: z.number().int().positive().nullable(),
    startedAtMs: z.number().int().nullable(),
    finishedAtMs: z.number().int().nullable(),
    triggerKind: CognitionTriggerKindSchema,
    sourceId: z.string().min(1).nullable(),
    sourceRevisionId: z.string().min(1).nullable(),
    triggerCreatedAtMs: z.number().int(),
    requestIdFingerprint: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    targetSpanRefs: TargetSpanRefsSchema,
    contextSpanRefs: TargetSpanRefsSchema,
    observedDeletionGeneration: z.number().int().nonnegative(),
    processorVersion: z.string().min(1),
    priority: z.number().int().nonnegative(),
    subjectKey: z.string().min(1).nullable(),
    windowPlan: WindowPlanSchema.nullable(),
  })
  .strict();

const CommandRecordSchema = z
  .object({
    commandId: z.string().min(1),
    operationId: z.string().min(1),
    channel: CognitionChannelSchema,
    kind: CognitionCommandKindSchema,
    commandText: z.string(),
    useForEvolution: z.boolean(),
    callerIdempotencyKey: z.string().min(1),
    agentRegistrationId: z.string().min(1).nullable(),
    targetHint: CognitionTargetHintSchema.nullable(),
    targetCognitionId: z.string().min(1).nullable(),
    finalResult: ExplicitCommandResultSchema.nullable(),
    finalCognitionId: z.string().min(1).nullable(),
    finalDetailCode: z.string().min(1).nullable(),
    notificationDeliveredAtMs: z.number().int().nullable(),
    createdAtMs: z.number().int(),
    finalizedAtMs: z.number().int().nullable(),
  })
  .strict()
  .refine(cognitionHookTargetAllowed)
  .refine(
    (command) =>
      command.commandText.length > 0 ||
      (command.kind === 'CORRECT' &&
        command.useForEvolution &&
        command.finalResult === 'SAVED' &&
        command.finalDetailCode === 'COGNITION_CORRECTED' &&
        command.finalizedAtMs !== null),
  );

export interface OperationJoinRow {
  operation_id: string;
  operation_kind: string;
  model_purpose: string;
  trigger_id: string;
  state: string;
  input_digest: string;
  permission_snapshot_json: string | null;
  policy_evaluation_id: string | null;
  policy_candidate_id: string | null;
  policy_validity_generation: number | null;
  policy_payload_digest: string | null;
  guidance_asset_id: string | null;
  user_max_rounds: number | null;
  effective_max_rounds: number | null;
  model_preparation_json: string | null;
  interpretation_rounds: number;
  retry_count: number;
  next_run_at_ms: number | null;
  waiting_deadline_ms: number | null;
  last_error_code: string | null;
  claim_token: string | null;
  claimed_at_ms: number | null;
  lease_until_ms: number | null;
  result_revision_id: string | null;
  failure_code: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  terminal_at_ms: number | null;
  terminal_seq: number | null;
  started_at_ms: number | null;
  finished_at_ms: number | null;
  kind: string;
  source_id: string | null;
  source_revision_id: string | null;
  trigger_created_at_ms: number;
  request_id_fingerprint: string | null;
  target_span_refs_json: string | null;
  context_span_refs_json: string;
  observed_deletion_generation: number;
  processor_version: string;
  priority: number;
  subject_key: string | null;
  window_plan_json: string | null;
}

export interface CommandRow {
  command_id: string;
  operation_id: string;
  channel: string;
  command_kind: string;
  command_text: string;
  use_for_evolution: number;
  caller_idempotency_key: string;
  agent_registration_id: string | null;
  target_hint_json: string | null;
  target_cognition_id: string | null;
  final_result: string | null;
  final_cognition_id: string | null;
  final_detail_code: string | null;
  notification_delivered_at_ms: number | null;
  created_at_ms: number;
  finalized_at_ms: number | null;
}

export const OPERATION_SELECT = `SELECT operation.operation_id, operation.trigger_id, operation.state,
       operation.operation_kind, operation.model_purpose, operation.input_digest, operation.permission_snapshot_json,
       operation.policy_evaluation_id, operation.policy_candidate_id, operation.policy_validity_generation,
       operation.policy_payload_digest, operation.guidance_asset_id,
       operation.user_max_rounds, operation.effective_max_rounds, operation.model_preparation_json,
       operation.interpretation_rounds, operation.retry_count, operation.due_at_ms AS next_run_at_ms,
       operation.waiting_deadline_ms, operation.last_error_code, operation.claim_token,
       operation.claimed_at_ms, operation.lease_until_ms, operation.result_revision_id,
       operation.failure_code, operation.created_at_ms, operation.updated_at_ms,
       operation.terminal_at_ms, operation.terminal_seq, operation.started_at_ms, operation.finished_at_ms,
       trigger.kind, trigger.source_id, trigger.source_revision_id,
       trigger.created_at_ms AS trigger_created_at_ms, trigger.request_id_fingerprint,
       trigger.target_span_refs_json, trigger.context_span_refs_json,
       trigger.observed_deletion_generation, trigger.processor_version, trigger.priority,
       trigger.subject_key, trigger.window_plan_json
  FROM cg_operations AS operation
  JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id`;

export function parseCognitionTargetSpanRefs(json: string | null): CognitionTargetSpanRef[] {
  if (json === null) return [];
  const parsed = TargetSpanRefsSchema.safeParse(JSON.parse(json));
  if (!parsed.success) throw new CognitionStateCorrupt();
  return parsed.data;
}

export function operationFromRow(row: OperationJoinRow): CognitionOperationRecord {
  const parsed = OperationRecordSchema.safeParse({
    operationId: row.operation_id,
    operationKind: row.operation_kind,
    modelPurpose: row.model_purpose,
    triggerId: row.trigger_id,
    state: row.state,
    inputDigest: row.input_digest,
    permissionSnapshot: row.permission_snapshot_json === null ? null : JSON.parse(row.permission_snapshot_json),
    policyEvaluationId: row.policy_evaluation_id,
    policyCandidateId: row.policy_candidate_id,
    policyValidityGeneration: row.policy_validity_generation,
    policyPayloadDigest: row.policy_payload_digest,
    guidanceAssetId: row.guidance_asset_id,
    userMaxRounds: row.user_max_rounds,
    effectiveMaxRounds: row.effective_max_rounds,
    modelPreparation: row.model_preparation_json === null ? null : JSON.parse(row.model_preparation_json),
    interpretationRounds: row.interpretation_rounds,
    retryCount: row.retry_count,
    nextRunAtMs: row.next_run_at_ms,
    waitingDeadlineMs: row.waiting_deadline_ms,
    lastErrorCode: row.last_error_code,
    claimToken: row.claim_token,
    claimedAtMs: row.claimed_at_ms,
    leaseUntilMs: row.lease_until_ms,
    resultRevisionId: row.result_revision_id,
    failureCode: row.failure_code,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    terminalAtMs: row.terminal_at_ms,
    terminalSeq: row.terminal_seq,
    startedAtMs: row.started_at_ms,
    finishedAtMs: row.finished_at_ms,
    triggerKind: row.kind,
    sourceId: row.source_id,
    sourceRevisionId: row.source_revision_id,
    triggerCreatedAtMs: row.trigger_created_at_ms,
    requestIdFingerprint: row.request_id_fingerprint,
    targetSpanRefs: parseCognitionTargetSpanRefs(row.target_span_refs_json),
    contextSpanRefs: parseCognitionTargetSpanRefs(row.context_span_refs_json),
    observedDeletionGeneration: row.observed_deletion_generation,
    processorVersion: row.processor_version,
    priority: row.priority,
    subjectKey: row.subject_key,
    windowPlan: row.window_plan_json === null ? null : JSON.parse(row.window_plan_json),
  });
  if (!parsed.success) throw new CognitionStateCorrupt();
  return parsed.data;
}

export function commandFromRow(row: CommandRow): CognitionCommandRecord {
  const parsed = CommandRecordSchema.safeParse({
    commandId: row.command_id,
    operationId: row.operation_id,
    channel: row.channel,
    kind: row.command_kind,
    commandText: row.command_text,
    useForEvolution: row.use_for_evolution === 1,
    callerIdempotencyKey: row.caller_idempotency_key,
    agentRegistrationId: row.agent_registration_id,
    targetHint: row.target_hint_json === null ? null : JSON.parse(row.target_hint_json),
    targetCognitionId: row.target_cognition_id,
    finalResult: row.final_result,
    finalCognitionId: row.final_cognition_id,
    finalDetailCode: row.final_detail_code,
    notificationDeliveredAtMs: row.notification_delivered_at_ms,
    createdAtMs: row.created_at_ms,
    finalizedAtMs: row.finalized_at_ms,
  });
  if (!parsed.success) throw new CognitionStateCorrupt();
  return parsed.data;
}
