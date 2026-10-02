import { createHash, randomUUID } from 'node:crypto';
import { CognitionModelPermanentFailure, type CognitionModelRequest, type ModelAttemptObserver } from './cognition-model-port.js';
import { CognitionClaimLost } from './cognition-orchestration-internals.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type { CognitionModelResolution, CognitionOperationRecord } from './cognition-persistence-contract.js';
import { cognitionRemotePermissionValid } from './cognition-remote-permission-fence.js';
import { resolveCognitionOperationGuidance } from './cognition-policy-port.js';

/** The round number is transport metadata, not a change to the frozen input. */
export function cognitionModelInputBindingDigest(request: CognitionModelRequest): string {
  return createHash('sha256')
    .update(JSON.stringify({ ...request, requestId: null }), 'utf8')
    .digest('hex');
}

export function cognitionModelAttemptObserver(
  dependencies: Pick<
    CognitionDependencies,
    'repository' | 'modelResolver' | 'dataLifecycle' | 'userId' | 'policy' | 'sourceEvidence' | 'modelInputSourceAllowed'
  >,
  operation: CognitionOperationRecord,
  model: CognitionModelResolution,
  modelCallId: string,
  roundNo: number,
): ModelAttemptObserver {
  let ordinal = 0;
  let pendingAttemptId: string | null = null;
  return {
    async beforeSend() {
      const current = dependencies.repository.getOperation(operation.operationId);
      if (current?.claimToken !== operation.claimToken || current?.state !== 'interpreting') throw new CognitionClaimLost();
      const permission = await cognitionRemotePermissionValid(dependencies, current);
      if (!permission.valid) throw new CognitionModelPermanentFailure('POLICY_INVALIDATED', 'the frozen model permission is no longer valid');
      const held = dependencies.repository.getOperation(operation.operationId);
      if (held?.claimToken !== operation.claimToken || held?.state !== 'interpreting') throw new CognitionClaimLost();
      if (resolveCognitionOperationGuidance(dependencies.policy, held, Date.now()) === null) {
        throw new CognitionModelPermanentFailure('POLICY_INVALIDATED', 'the frozen Cognition policy is no longer valid');
      }
      const attemptId = randomUUID();
      dependencies.repository.insertModelAttempt({
        attemptId,
        operationId: operation.operationId,
        modelCallId,
        roundNo,
        ordinal: ordinal + 1,
        profileId: model.profileId,
        profileGeneration: model.profileGeneration,
        destinationFingerprint: model.destinationFingerprint,
        sentAtMs: Date.now(),
      });
      ordinal += 1;
      pendingAttemptId = attemptId;
    },
    settle(result) {
      if (pendingAttemptId === null) throw new CognitionClaimLost();
      dependencies.repository.settleModelAttempt(pendingAttemptId, {
        state: result.state,
        responseModelId: result.responseModelId ?? null,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        latencyMs: result.latencyMs,
        errorCode: result.errorCode,
        settledAtMs: Date.now(),
      });
      pendingAttemptId = null;
    },
  };
}
