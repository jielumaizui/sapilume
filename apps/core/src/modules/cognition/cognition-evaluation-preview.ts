import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { freezeModelInputPermissions, modelInputPermissionsCurrent } from '../data-lifecycle/model-input-permission.js';
import type { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import { COGNITION_TERMINAL_STATES } from './cognition-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import { cognitionModelInputBindingDigest } from './cognition-model-attempt-facts.js';
import {
  CognitionModelCallAborted,
  CognitionModelPermanentFailure,
  type CognitionModelResult,
  CognitionModelTransientFailure,
  type ModelAttemptObserver,
  validCognitionGuidance,
} from './cognition-model-port.js';
import { resolveCognitionOperationGuidance } from './cognition-policy-port.js';
import type { CognitionRelationPolicy } from './cognition-relation-policy.js';
import type { CognitionSourceProvenancePolicy } from './cognition-source-provenance-policy.js';

export interface CognitionEvaluationPreviewInput {
  readonly operationId: string;
  readonly profileRef?: { readonly profileId: string; readonly generation: number } | undefined;
  readonly roundNo: number;
  readonly maxRetryRounds: 1 | 2 | 3 | null;
  readonly guidanceText: string;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
  readonly canSend: () => boolean | Promise<boolean>;
  readonly attempt: ModelAttemptObserver;
}

export type CognitionEvaluationPreviewResult =
  | { readonly state: 'INPUT_UNAVAILABLE'; readonly reason: string }
  | { readonly state: 'RETRYABLE'; readonly nextDueAtMs: number }
  | { readonly state: 'READY'; readonly result: CognitionModelResult };

/** Uses the original frozen CG input; EV owns the preview attempt and result. */
export class CognitionEvaluationPreview {
  constructor(
    private readonly dependencies: CognitionDependencies,
    private readonly admission: CognitionAdmissionPolicy,
    private readonly relations: CognitionRelationPolicy,
    private readonly provenance: CognitionSourceProvenancePolicy,
  ) {}

  async run(input: CognitionEvaluationPreviewInput): Promise<CognitionEvaluationPreviewResult> {
    if (!validCognitionGuidance(input.guidanceText)) return { state: 'INPUT_UNAVAILABLE', reason: 'GUIDANCE_INVALID' };
    const operation = this.dependencies.repository.getOperation(input.operationId);
    const frozen = operation?.modelPreparation;
    if (
      (operation?.operationKind !== 'INTERPRETATION' && operation?.operationKind !== 'CONSOLIDATION') ||
      frozen === null ||
      frozen === undefined ||
      operation.permissionSnapshot === null ||
      operation.userMaxRounds === null ||
      !COGNITION_TERMINAL_STATES.includes(operation.state as never)
    )
      return { state: 'INPUT_UNAVAILABLE', reason: 'MODEL_PREPARATION_MISSING' };
    const maxRounds = Math.min(operation.userMaxRounds, input.maxRetryRounds ?? operation.userMaxRounds);
    if (!Number.isInteger(input.roundNo) || input.roundNo < 1 || input.roundNo > maxRounds) return { state: 'INPUT_UNAVAILABLE', reason: 'ROUND_OUT_OF_RANGE' };
    const model =
      input.profileRef === undefined
        ? await this.dependencies.modelResolver(operation.permissionSnapshot)
        : ((await this.dependencies.previewModelResolver?.(input.profileRef)) ?? null);
    if (
      model === null ||
      (input.profileRef === undefined &&
        (model.profileId !== frozen.profileId ||
          model.profileGeneration !== frozen.profileGeneration ||
          model.destinationFingerprint !== frozen.destinationFingerprint ||
          model.capabilityFingerprint !== frozen.capabilityFingerprint))
    )
      return { state: 'INPUT_UNAVAILABLE', reason: 'MODEL_PROFILE_CHANGED' };
    if (this.provenance.barrierTripped([...operation.targetSpanRefs, ...operation.contextSpanRefs], operation.observedDeletionGeneration)) {
      return { state: 'INPUT_UNAVAILABLE', reason: 'SOURCE_DELETED' };
    }
    const refs = [...operation.targetSpanRefs, ...operation.contextSpanRefs];
    if (
      refs.length === 0 ||
      frozen.targetSpanIds.join('\0') !== operation.targetSpanRefs.map((ref) => ref.evidenceSpanId).join('\0') ||
      frozen.contextSpanIds.join('\0') !== operation.contextSpanRefs.map((ref) => ref.evidenceSpanId).join('\0')
    )
      return { state: 'INPUT_UNAVAILABLE', reason: 'FROZEN_REFS_CHANGED' };
    const bundle = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose:
        operation.operationKind === 'CONSOLIDATION'
          ? 'COGNITION_CONSOLIDATION'
          : operation.triggerKind === 'AUTOMATIC_WINDOW'
            ? 'AUTOMATIC_COVERAGE'
            : 'EXPLICIT_COMMAND',
      evidenceSpanIds: refs.map((ref) => ref.evidenceSpanId),
    });
    const candidates = this.relations.readFrozenRequestCandidates(frozen.candidateRevisionIds);
    if (
      bundle.spans.length !== refs.length ||
      candidates === null ||
      candidates.map((candidate) => candidate.revisionId).join('\0') !== frozen.candidateRevisionIds.join('\0')
    )
      return { state: 'INPUT_UNAVAILABLE', reason: 'FROZEN_INPUT_UNAVAILABLE' };
    const oldGuidance = resolveCognitionOperationGuidance(this.dependencies.policy, operation, Date.now());
    if (oldGuidance === null) return { state: 'INPUT_UNAVAILABLE', reason: 'ORIGINAL_POLICY_INVALIDATED' };
    const command = this.dependencies.repository.findCommandByOperationId(operation.operationId);
    const originalRequest = { ...this.admission.buildModelRequest(command, operation, bundle, input.roundNo, candidates), guidanceText: oldGuidance };
    if (cognitionModelInputBindingDigest(originalRequest) !== frozen.inputBindingDigest || originalRequest.referenceTimeMs !== frozen.referenceTimeMs) {
      return { state: 'INPUT_UNAVAILABLE', reason: 'FROZEN_BINDING_CHANGED' };
    }
    const basisRefs = frozen.candidateRevisionIds.flatMap((id) => this.dependencies.repository.listRevisionBasisRefs(id));
    const basisSpans =
      basisRefs.length === 0
        ? []
        : this.dependencies.sourceEvidence.read({
            mode: 'EXACT_SPANS',
            purpose: 'AUTOMATIC_COVERAGE',
            evidenceSpanIds: [...new Set(basisRefs.map((ref) => ref.evidenceSpanId))],
          }).spans;
    if (basisSpans.length !== new Set(basisRefs.map((ref) => ref.evidenceSpanId)).size)
      return { state: 'INPUT_UNAVAILABLE', reason: 'FROZEN_INPUT_UNAVAILABLE' };
    const sourceIds = [...new Set([...bundle.spans, ...basisSpans].map((span) => span.sourceId))];
    const permissions = freezeModelInputPermissions(
      this.dependencies.dataLifecycle,
      this.dependencies.userId(),
      exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: model.profileId,
        profileGeneration: model.profileGeneration,
        modelRole: 'LLM',
        modelPurpose: 'EVOLUTION_EVALUATION',
        destinationFingerprint: model.destinationFingerprint,
      }),
      sourceIds,
    );
    if (permissions === null || sourceIds.some((sourceId) => this.dependencies.modelInputSourceAllowed?.(sourceId) === false))
      return { state: 'INPUT_UNAVAILABLE', reason: 'MODEL_PERMISSION_UNAVAILABLE' };
    input.attempt.bindProfile?.({
      role: 'LLM',
      profileId: model.profileId,
      profileGeneration: model.profileGeneration,
      destinationFingerprint: model.destinationFingerprint,
      permissionId: permissions[0]!.permissionId,
      permissionGeneration: permissions[0]!.permissionGeneration,
      inputPermissions: permissions,
    });
    const dependencies = this.dependencies;
    const provenance = this.provenance;
    const attempt: ModelAttemptObserver = {
      async beforeSend(reservation) {
        if (
          !(await input.canSend()) ||
          !modelInputPermissionsCurrent(dependencies.dataLifecycle, dependencies.userId(), permissions) ||
          sourceIds.some((sourceId) => dependencies.modelInputSourceAllowed?.(sourceId) === false) ||
          provenance.barrierTripped([...refs, ...basisSpans], operation.observedDeletionGeneration)
        )
          throw new CognitionModelPermanentFailure('POLICY_INVALIDATED', 'evaluation permission or input became invalid');
        await input.attempt.beforeSend(reservation);
      },
      settle: (result) => input.attempt.settle(result),
    };
    let result: CognitionModelResult;
    try {
      result = await model.adapter.interpret(
        { ...originalRequest, guidanceText: input.guidanceText },
        {
          deadlineMs: Math.min(input.deadlineMs, Date.now() + model.timeoutMs),
          signal: input.signal,
          attempt,
          attemptLimit: frozen.attemptLimit,
          repairLimit: frozen.repairLimit,
        },
      );
    } catch (error) {
      if (
        !input.signal.aborted &&
        input.roundNo < maxRounds &&
        (error instanceof CognitionModelTransientFailure || error instanceof CognitionModelCallAborted)
      ) {
        return {
          state: 'RETRYABLE',
          nextDueAtMs: Date.now() + this.dependencies.retryPolicy.delayMs(input.roundNo, operation.operationId),
        };
      }
      throw error;
    }
    return { state: 'READY', result: { ...result, batch: this.admission.validateModelBatch(result.batch, originalRequest, result.httpAttempts) } };
  }
}
