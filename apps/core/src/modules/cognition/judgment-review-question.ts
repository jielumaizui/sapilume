import { createHash, randomUUID } from 'node:crypto';
import type { SqliteCognitionJudgmentReviewStore } from '../../adapters/sqlite/cognition-judgment-review-store.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { freezeModelInputPermissions, modelInputPermissionsCurrent } from '../data-lifecycle/model-input-permission.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { P5Settings } from '../user-control/p5-settings.js';
import { cognitionModelPermissionScope } from './cognition-model-permission.js';
import type { JudgmentReviewModelDependencies, JudgmentReviewOpportunity } from './judgment-review-contract.js';
import { reviewSettingKind } from './judgment-review-setting.js';
import { REVIEW_QUESTION_VERSION, type ReviewQuestionRequest } from './review-question-contract.js';

/** One optional wording call on the existing review claim; local templates never enter this path. */
export async function generateReviewQuestion(input: {
  readonly store: SqliteCognitionJudgmentReviewStore;
  readonly opportunity: JudgmentReviewOpportunity;
  readonly claim: OwnerWorkClaim;
  readonly sources: SourceEvidence;
  readonly settings: P5Settings;
  readonly model: JudgmentReviewModelDependencies;
  readonly current: () => boolean;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { opportunity, store, claim, model, signal } = input;
  if (!input.current()) {
    store.invalidateClaim(claim, Date.now());
    return;
  }
  if (opportunity.questionIntent === null) throw new Error('JUDGMENT_REVIEW_QUESTION_INTENT_MISSING');
  if (opportunity.modelAttemptState !== null) {
    store.settleQuestion(claim, null, 'QUESTION_SEND_NOT_REPEATABLE', Date.now());
    return;
  }
  const resolved = await model.modelResolver().catch(() => null);
  if (resolved?.adapter.question === undefined) {
    store.settleQuestion(claim, null, 'QUESTION_MODEL_UNAVAILABLE', Date.now());
    return;
  }
  const scope = cognitionModelPermissionScope(resolved, 'REVIEW_QUESTION');
  const refs = opportunity.questionIntent.evidenceRefs;
  const spans = input.sources.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: refs }).spans;
  if (spans.length !== refs.length || spans.some((span) => span.role !== 'USER' || !span.eligibleForCognition)) {
    store.invalidateClaim(claim, Date.now());
    return;
  }
  const provenance = input.sources.evidenceProvenance(refs);
  const sourceIds = [...new Set(spans.map((span) => span.sourceId))];
  const permissions = freezeModelInputPermissions(model.dataLifecycle, model.userId(), scope, sourceIds);
  if (permissions === null || sourceIds.some((sourceId) => model.modelInputSourceAllowed?.(sourceId) === false)) {
    store.settleQuestion(claim, null, 'QUESTION_PERMISSION_UNAVAILABLE', Date.now());
    return;
  }
  const grant = model.dataLifecycle.dataUseGrant(permissions[0]!.permissionId);
  if (grant === null) throw new Error('JUDGMENT_REVIEW_MODEL_PERMISSION_MISSING');
  const request: ReviewQuestionRequest = {
    requestId: randomUUID(),
    target: opportunity.target,
    intent: opportunity.questionIntent,
    spans: spans.map((span) => ({ evidenceSpanId: span.evidenceSpanId, role: 'USER', quote: span.quote })),
  };
  const stillCurrent = (): boolean => {
    const live = input.sources.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: refs }).spans;
    return (
      !signal.aborted &&
      input.current() &&
      input.settings.reviewAllowed(reviewSettingKind(opportunity.reviewKind)) &&
      model.modelProfileCurrent(resolved.profileId, resolved.profileGeneration) &&
      modelInputPermissionsCurrent(model.dataLifecycle, model.userId(), permissions) &&
      sourceIds.every((sourceId) => model.modelInputSourceAllowed?.(sourceId) !== false) &&
      live.length === spans.length &&
      live.every((span) => span.role === 'USER' && span.eligibleForCognition) &&
      input.sources.evidenceProvenance(refs).sourceCutDigest === provenance.sourceCutDigest &&
      provenance.items.every((item) => model.dataLifecycle.deletionBarrierFor('source', item.sourceId) === null)
    );
  };
  let sent = false;
  try {
    const result = await resolved.adapter.question(request, {
      deadlineMs: Math.min(claim.deadlineMs, Date.now() + Math.min(resolved.timeoutMs, 25_000)),
      signal,
      attemptLimit: 1,
      repairLimit: 0,
      attempt: {
        beforeSend: () => {
          store.beginModelAttempt({
            claim,
            nowMs: Date.now(),
            snapshot: {
              attemptId: request.requestId,
              purpose: 'REVIEW_QUESTION',
              promptVersion: REVIEW_QUESTION_VERSION,
              inputDigest: createHash('sha256').update(canonicalJsonScj1(request)).digest('hex'),
              profileId: resolved.profileId,
              profileGeneration: resolved.profileGeneration,
              destinationFingerprint: resolved.destinationFingerprint,
              permissionId: grant.permissionId,
              permissionGeneration: grant.generation,
              inputPermissions: permissions.map(({ permissionId, permissionGeneration }) => ({ permissionId, permissionGeneration })),
              restoreEpoch: opportunity.restoreEpoch,
              sourceCutDigest: provenance.sourceCutDigest,
              evidenceRefs: refs,
            },
            check: () => {
              if (!stillCurrent()) throw new Error('JUDGMENT_REVIEW_MODEL_ADMISSION_STALE');
            },
          });
          sent = true;
        },
        settle: (outcome) =>
          store.settleModelAttempt(
            claim,
            {
              state: outcome.state === 'COMPLETED' ? 'SENT' : 'SENT_UNKNOWN',
              inputTokens: outcome.inputTokens,
              outputTokens: outcome.outputTokens,
              latencyMs: Math.trunc(outcome.latencyMs),
              errorCode: outcome.errorCode,
              responseModelId: outcome.responseModelId ?? null,
            },
            Date.now(),
          ),
      },
    });
    if (!stillCurrent()) {
      if (!input.current()) store.invalidateClaim(claim, Date.now());
      else store.settleQuestion(claim, null, 'QUESTION_INPUT_CHANGED', Date.now());
      return;
    }
    if (!sent || store.require(claim.workId).modelAttemptState !== 'SENT') throw new Error('JUDGMENT_REVIEW_MODEL_NOT_SENT');
    store.settleQuestion(claim, result.question, result.question === null ? 'QUESTION_NOT_ACTIONABLE' : null, Date.now());
  } catch {
    if (sent && store.require(claim.workId).modelAttemptState === 'SEND_INTENT_DURABLE')
      store.settleModelAttempt(
        claim,
        { state: 'SENT_UNKNOWN', inputTokens: null, outputTokens: null, latencyMs: null, errorCode: null, responseModelId: null },
        Date.now(),
      );
    if (!input.current()) store.invalidateClaim(claim, Date.now());
    else store.settleQuestion(claim, null, 'QUESTION_MODEL_UNAVAILABLE', Date.now());
  }
}
