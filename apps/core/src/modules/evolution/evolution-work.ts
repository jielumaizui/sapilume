import { createHash, randomUUID } from 'node:crypto';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle.js';
import type { OwnerWorkClaim, OwnerWorkFailure } from '../../support/durable-work/owner-work-contract.js';
import type { EvolutionDependency } from './evolution-persistence-contract.js';
import type { NudgeFeedbackV1 } from '../source-evidence/nudge-feedback.js';
import { BASELINE_BEHAVIOR_BUNDLE, BehaviorPolicyBundleSchema, contextQaDigest } from './behavior-policy.js';
import { SIGNAL_RETENTION_MS, EvolutionCommandConflict } from './evolution-comparison.js';
import { EvolutionDiscovery, SCAN_PAGE_LIMIT } from './evolution-discovery.js';

export class EvolutionWork extends EvolutionDiscovery {
  readonly participantId = 'evolution-feedback-scan';
  readonly participantName = 'EVOLUTION' as const;
  readonly lane = 'MAINTENANCE' as const;
  summary(): {
    readonly programmeId: string | null;
    readonly enabled: boolean;
    readonly revision: number;
    readonly commandGeneration: number;
    readonly remoteAttemptBudget: number;
    readonly signalCount: number;
    readonly scanFailures: number;
    readonly scanErrorCode: string | null;
  } {
    const programme = this.repository.findProgramme(this.userId);
    return {
      programmeId: programme?.programmeId ?? null,
      enabled: programme?.enabled ?? false,
      revision: programme?.revision ?? 0,
      commandGeneration: programme?.commandGeneration ?? 0,
      remoteAttemptBudget: programme?.dailyRemoteAttemptBudget ?? 0,
      signalCount: programme === null ? 0 : this.repository.countSignals(programme.programmeId),
      scanFailures: programme?.scanFailures ?? 0,
      scanErrorCode: programme?.scanErrorCode ?? null,
    };
  }

  overview() {
    const programme = this.summary();
    return {
      ...programme,
      policy: programme.programmeId === null ? null : this.repository.policyState(programme.programmeId),
      shadow: programme.programmeId === null ? null : this.repository.currentShadow(programme.programmeId),
      nudge: this.eligibleNudge(Date.now()),
    };
  }

  protected eligibleContextPolicy(nowMs: number, suspendUnavailable: boolean) {
    const policy = this.repository.activeBehaviorPolicy(this.userId, nowMs);
    const programme = this.repository.findProgramme(this.userId);
    if (policy === null || programme === null) return null;
    const qaStatus = this.contextPolicyQaStatus(policy.evaluationId, policy.bundle);
    const cognitionCurrent = this.cognitionBindingCurrent(policy.evaluationId);
    if (qaStatus === 'QUALIFIED' && cognitionCurrent) {
      const { bundle, ...identity } = policy;
      return { ...identity, ...bundle.context, qaPayloadDigest: contextQaDigest(bundle) };
    }
    if (suspendUnavailable) {
      const state = this.repository.policyState(programme.programmeId);
      if (
        state.activeEvaluationId === policy.evaluationId &&
        this.repository.suspendBehaviorPolicyForBinding({
          programmeId: programme.programmeId,
          evaluationId: policy.evaluationId,
          expectedPolicyRevision: state.revision,
          reasonCode: !cognitionCurrent ? 'COGNITION_BINDING_CHANGED' : qaStatus === 'EXPIRED' ? 'QA_QUALIFICATION_EXPIRED' : 'QA_BINDING_CHANGED',
          nowMs,
        })
      ) {
        const shadow = this.repository.currentShadow(programme.programmeId);
        if (shadow !== null)
          this.repository.cancelShadow({
            programmeId: programme.programmeId,
            shadowId: shadow.shadowId,
            reasonCode: 'BASELINE_CHANGED',
            nowMs,
          });
      }
    }
    return null;
  }

  startShadow(input: { readonly commandId: string; readonly candidateId: string; readonly expectedBaselineRevision: number }): {
    readonly shadowId: string;
  } {
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.repository.transact(() => {
      const replay = this.repository.commandReceipt(input.commandId);
      if (replay !== null) {
        if (replay.kind !== 'SHADOW_START' || replay.fingerprint !== fingerprint || replay.resultRef === null) throw new EvolutionCommandConflict();
        return { shadowId: replay.resultRef };
      }
      const nowMs = Date.now();
      const programme = this.repository.findProgramme(this.userId);
      if (programme === null || !programme.enabled || this.repository.currentShadow(programme.programmeId) !== null) throw new EvolutionCommandConflict();
      const contextSource = this.repository.contextShadowSource(this.userId, input.candidateId);
      const retrySource = contextSource === null ? this.repository.retryShadowSource(this.userId, input.candidateId) : null;
      const guidanceSource = contextSource === null && retrySource === null ? this.repository.guidanceShadowSource(this.userId, input.candidateId) : null;
      const source = contextSource ?? retrySource ?? guidanceSource;
      const retryCandidate = retrySource === null ? null : this.repository.activationCandidate(this.userId, retrySource.evaluationId);
      const guidanceCandidate = guidanceSource === null ? null : this.repository.activationCandidate(this.userId, guidanceSource.evaluationId);
      const profile = guidanceSource === null ? null : this.currentCognitionModelIdentity?.();
      const remoteGrant =
        profile === null || profile === undefined
          ? null
          : exactEligibleDataUseGrant(
              this.dataLifecycle.checkEligibility({
                useKind: 'MODEL_PROCESSING',
                userId: this.userId,
                scope: exactDataUseScope({
                  processingLocation: 'REMOTE',
                  provider: profile.profileId,
                  profileGeneration: profile.profileGeneration,
                  modelRole: 'LLM',
                  modelPurpose: 'EVOLUTION_EVALUATION',
                  destinationFingerprint: profile.destinationFingerprint,
                }),
              }),
            );
      if (
        source === null ||
        source.programmeId !== programme.programmeId ||
        source.restoreEpoch !== this.repository.currentRestoreEpoch() ||
        source.validUntilMs <= nowMs ||
        !this.validEvaluationDependencies(source.evaluationId) ||
        (contextSource !== null && !this.candidateQaReady(contextSource.evaluationId, contextSource.payloadDigest)) ||
        (retrySource !== null &&
          (retryCandidate === null ||
            !this.cognitionBindingCurrent(retrySource.evaluationId) ||
            this.contextPolicyQaStatus(retrySource.evaluationId, BehaviorPolicyBundleSchema.parse(JSON.parse(retryCandidate.bundleJson))) !== 'QUALIFIED')) ||
        (guidanceSource !== null &&
          (guidanceCandidate === null ||
            !this.cognitionBindingCurrent(guidanceSource.evaluationId) ||
            this.contextPolicyQaStatus(guidanceSource.evaluationId, BehaviorPolicyBundleSchema.parse(JSON.parse(guidanceCandidate.bundleJson))) !==
              'QUALIFIED' ||
            remoteGrant === null ||
            !this.repository.remoteShadowBudgetAvailable(programme.programmeId, nowMs)))
      )
        throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(programme.programmeId);
      if (
        policy.revision !== input.expectedBaselineRevision ||
        policy.revision !== source.baselinePolicyRevision ||
        policy.activeCandidateId !== source.baselineCandidateId ||
        policy.activeEvaluationId !== source.baselineEvaluationId ||
        policy.state === 'SUSPENDED' ||
        policy.activeCandidateId === input.candidateId
      )
        throw new EvolutionCommandConflict();
      const baseline = policy.state === 'ACTIVE' ? this.eligibleContextPolicy(nowMs, false) : null;
      if (policy.state === 'ACTIVE' && baseline === null) throw new EvolutionCommandConflict();
      const shadowId = randomUUID();
      if (contextSource !== null) {
        this.repository.startContextShadow({
          shadowId,
          programmeId: programme.programmeId,
          candidateId: input.candidateId,
          sourceEvaluationId: contextSource.evaluationId,
          baselineCandidateId: baseline?.candidateId ?? null,
          baselineEvaluationId: baseline?.evaluationId ?? null,
          baselinePolicyRevision: policy.revision,
          baselineBudgetPercent: baseline?.optionalBudgetPercent ?? 100,
          baselineContextPolicy:
            baseline === null
              ? { weightMode: 'EQUAL', route: 'CURRENT', optionalBudgetPercent: 100 }
              : { weightMode: baseline.weightMode, route: baseline.route, optionalBudgetPercent: baseline.optionalBudgetPercent },
          remote: contextSource.remote,
          nowMs,
          validUntilMs: Math.min(nowMs + 7 * 86_400_000, contextSource.validUntilMs),
          restoreEpoch: contextSource.restoreEpoch,
        });
      } else if (retrySource !== null) {
        this.repository.startRetryShadow({
          shadowId,
          programmeId: programme.programmeId,
          candidateId: input.candidateId,
          sourceEvaluationId: retrySource.evaluationId,
          baselineCandidateId: baseline?.candidateId ?? null,
          baselineEvaluationId: baseline?.evaluationId ?? null,
          baselinePolicyRevision: policy.revision,
          nowMs,
          validUntilMs: Math.min(nowMs + 7 * 86_400_000, retrySource.validUntilMs),
          restoreEpoch: retrySource.restoreEpoch,
        });
      } else if (guidanceSource !== null) {
        this.repository.startGuidanceShadow({
          shadowId,
          programmeId: programme.programmeId,
          candidateId: input.candidateId,
          sourceEvaluationId: guidanceSource.evaluationId,
          baselineCandidateId: baseline?.candidateId ?? null,
          baselineEvaluationId: baseline?.evaluationId ?? null,
          baselinePolicyRevision: policy.revision,
          nowMs,
          validUntilMs: Math.min(nowMs + 7 * 86_400_000, guidanceSource.validUntilMs),
          restoreEpoch: guidanceSource.restoreEpoch,
        });
      }
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'SHADOW_START',
        fingerprint,
        resultRef: shadowId,
        nowMs,
      });
      return { shadowId };
    });
  }

  cancelShadow(input: { readonly commandId: string; readonly shadowId: string; readonly expectedSessionRevision: number }): {
    readonly cancelled: true;
  } {
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.repository.transact(() => {
      const replay = this.repository.commandReceipt(input.commandId);
      if (replay !== null) {
        if (replay.kind !== 'SHADOW_CANCEL' || replay.fingerprint !== fingerprint) throw new EvolutionCommandConflict();
        return { cancelled: true };
      }
      const programme = this.repository.findProgramme(this.userId);
      const shadow = programme === null ? null : this.repository.currentShadow(programme.programmeId);
      if (programme === null || shadow?.shadowId !== input.shadowId || shadow.revision !== input.expectedSessionRevision) throw new EvolutionCommandConflict();
      const nowMs = Date.now();
      if (
        !this.repository.cancelShadow({
          programmeId: programme.programmeId,
          shadowId: input.shadowId,
          reasonCode: 'USER_CANCELLED',
          nowMs,
        })
      )
        throw new EvolutionCommandConflict();
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'SHADOW_CANCEL',
        fingerprint,
        resultRef: input.shadowId,
        nowMs,
      });
      return { cancelled: true };
    });
  }

  requalifySuspendedContext(input: { readonly commandId: string; readonly expectedProgrammeRevision: number; readonly expectedPolicyRevision: number }): {
    readonly evaluationId: string;
  } {
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.repository.transact(() => {
      const replay = this.repository.commandReceipt(input.commandId);
      if (replay !== null) {
        if (replay.kind !== 'REQUALIFY' || replay.fingerprint !== fingerprint || replay.resultRef === null) throw new EvolutionCommandConflict();
        return { evaluationId: replay.resultRef };
      }
      const nowMs = Date.now();
      const programme = this.repository.findProgramme(this.userId);
      if (
        programme === null ||
        !programme.enabled ||
        programme.revision !== input.expectedProgrammeRevision ||
        this.repository.openOfflineEvaluation(programme.programmeId) !== null
      ) {
        throw new EvolutionCommandConflict();
      }
      const policy = this.repository.policyState(programme.programmeId);
      if (
        policy.state !== 'SUSPENDED' ||
        policy.revision !== input.expectedPolicyRevision ||
        policy.activeCandidateId === null ||
        policy.activeEvaluationId === null
      )
        throw new EvolutionCommandConflict();
      const bundle = this.repository.candidateBundle(policy.activeCandidateId);
      if (bundle === null) throw new EvolutionCommandConflict();
      const contextChanged = contextQaDigest(bundle) !== contextQaDigest(BASELINE_BEHAVIOR_BUNDLE);
      const cognitionChanged = bundle.cognition.guidanceText !== '' || bundle.cognition.maxRetryRounds !== null;
      const cognition = cognitionChanged ? this.cognitionRequalificationEvidence(programme, policy.activeCandidateId, bundle, policy.updatedAtMs, nowMs) : null;
      if (cognitionChanged && cognition === null) throw new EvolutionCommandConflict();
      const evaluationId = randomUUID();
      if (!contextChanged) {
        if (cognition === null) throw new EvolutionCommandConflict();
        this.repository.freezeCognitionRequalification({
          evaluationId,
          programmeId: programme.programmeId,
          candidateId: policy.activeCandidateId,
          suspendedEvaluationId: policy.activeEvaluationId,
          policyRevision: policy.revision,
          nowMs,
          restoreEpoch: this.repository.currentRestoreEpoch(),
          ...cognition,
        });
      } else {
        const contextAssetId = this.repository.contextAssetId(policy.activeCandidateId);
        if (contextAssetId === null) throw new EvolutionCommandConflict();
        const candidate = this.repository.contextCandidatePolicy(contextAssetId);
        if (candidate === null || (!candidate.remote && !this.context.listOnlyByUserChoice())) throw new EvolutionCommandConflict();
        const asset = this.contextAssetSupport(programme.programmeId, contextAssetId);
        if (asset === null) throw new EvolutionCommandConflict();
        const excluded = new Set(this.repository.priorContextVerificationRunIds(programme.programmeId));
        const cut = this.contextCutPreview(nowMs, excluded, null, policy.updatedAtMs);
        if (cut.state !== 'READY') throw new EvolutionCommandConflict();
        const training = cut.units.filter((unit) => unit.split === 'TRAINING');
        if (training.length < 8) throw new EvolutionCommandConflict();
        if (!candidate.remote) {
          if (candidate.context.weightMode !== 'EQUAL' || candidate.context.route !== 'CURRENT' || candidate.context.optionalBudgetPercent === 100)
            throw new EvolutionCommandConflict();
          const issueGroups = new Set<string>();
          let issueUnits = 0;
          let baselineChars = 0;
          let candidateChars = 0;
          for (const unit of training) {
            const comparison = this.compareContextUnit(unit, programme.programmeId, 100, candidate.context.optionalBudgetPercent);
            if (comparison.state !== 'READY') throw new EvolutionCommandConflict();
            if (comparison.result.droppedIrrelevantCount > 0) {
              issueUnits += 1;
              issueGroups.add(unit.groupId);
            }
            baselineChars += comparison.result.baselineOrdinaryChars;
            candidateChars += comparison.result.candidateOrdinaryChars;
          }
          if (baselineChars === 0 || issueUnits < 3 || issueGroups.size < 2 || candidateChars > baselineChars * 0.9) throw new EvolutionCommandConflict();
        }
        const freshDependencies = this.contextFeedbackDependencies(cut.units, programme.programmeId);
        if (freshDependencies === null) throw new EvolutionCommandConflict();
        const dependencies = new Map<string, EvolutionDependency>();
        for (const dependency of [...asset.dependencies, ...freshDependencies, ...(cognition?.dependencies ?? [])])
          dependencies.set(JSON.stringify(dependency), dependency);
        if (dependencies.size > 1_000 || cut.units.length + (cognition?.units.length ?? 0) > 100) throw new EvolutionCommandConflict();
        const validUntilMs = Math.min(
          nowMs + SIGNAL_RETENTION_MS,
          asset.expiresAtMs,
          cognition?.validUntilMs ?? Number.MAX_SAFE_INTEGER,
          ...cut.units.map((unit) => unit.expiresAtMs),
        );
        if (validUntilMs <= nowMs) throw new EvolutionCommandConflict();
        this.repository.freezeContextRequalification({
          evaluationId,
          programmeId: programme.programmeId,
          candidateId: policy.activeCandidateId,
          suspendedEvaluationId: policy.activeEvaluationId,
          policyRevision: policy.revision,
          nowMs,
          validUntilMs,
          restoreEpoch: this.repository.currentRestoreEpoch(),
          units: cut.units,
          dependencies: [...dependencies.values()],
          remote: asset.remote,
          ...(cognition === null ? {} : { cognition }),
        });
      }
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'REQUALIFY',
        fingerprint,
        resultRef: evaluationId,
        nowMs,
      });
      return { evaluationId };
    });
  }

  captureContextShadowFrame(input: {
    readonly runId: string;
    readonly packIdentity: string;
    readonly policyCandidateId: string | null;
    readonly policyEvaluationId: string | null;
  }): void {
    const programme = this.repository.findProgramme(this.userId);
    if (programme === null || !programme.enabled || this.repository.currentShadow(programme.programmeId) === null) return;
    const packId = this.context.packIdForIdentity(input.packIdentity, input.runId);
    if (packId === null) throw new Error('EVOLUTION_SHADOW_COMMITTED_PACK_MISSING');
    const frame = this.context.samePoolSourceRefs(packId);
    const query = this.context.evaluationInputRef({ kind: 'EXACT_SOURCE', packId });
    const dependencies: EvolutionDependency[] = [];
    if (frame !== null && frame.runId === input.runId) {
      dependencies.push({ owner: 'CT', refKind: 'PACK', refId: packId, refGeneration: String(frame.expiresAtMs) });
      for (const source of frame.evidenceSources) {
        dependencies.push({ owner: 'SE', refKind: 'SOURCE', refId: source.sourceId, refGeneration: source.sourceRevisionId });
      }
    }
    if (query !== null) {
      dependencies.push({ owner: 'SE', refKind: 'SOURCE', refId: query.sourceId, refGeneration: query.sourceRevisionId });
    }
    this.repository.captureContextShadowFrame({
      programmeId: programme.programmeId,
      runId: input.runId,
      packId,
      baselineCandidateId: input.policyCandidateId,
      baselineEvaluationId: input.policyEvaluationId,
      dependencies: [...new Map(dependencies.map((dependency) => [JSON.stringify(dependency), dependency])).values()],
      nowMs: Date.now(),
    });
  }

  capturePreparedCognitionOperation(input: {
    readonly operationId: string;
    readonly policyCandidateId: string | null;
    readonly policyEvaluationId: string | null;
  }): void {
    const programme = this.repository.findProgramme(this.userId);
    if (programme === null || !programme.enabled) return;
    this.repository.captureRetryShadowPrepared({ programmeId: programme.programmeId, ...input, nowMs: Date.now() });
    this.repository.captureGuidanceShadowPrepared({ programmeId: programme.programmeId, ...input, nowMs: Date.now() });
  }

  eligibleNudge(nowMs: number) {
    const programme = this.repository.findProgramme(this.userId);
    if (programme === null || !programme.enabled) return null;
    const nudge = this.repository.eligibleNudge(programme.programmeId, nowMs);
    return nudge !== null && this.validEvaluationDependencies(nudge.evaluationId) ? nudge : null;
  }

  acknowledgeNudge(input: { readonly commandId: string; readonly candidateId: string; readonly promptRevision: number }) {
    return this.repository.transact(() => {
      const replay = this.repository.nudgePresentation(input.commandId);
      if (replay !== null) {
        if (
          replay.candidateId !== input.candidateId ||
          replay.promptRevision !== input.promptRevision ||
          replay.programmeId !== this.repository.findProgramme(this.userId)?.programmeId
        )
          throw new EvolutionCommandConflict();
        return { presentationId: replay.presentationId };
      }
      const nowMs = Date.now();
      const nudge = this.eligibleNudge(nowMs);
      if (nudge?.candidateId !== input.candidateId || nudge.promptRevision !== input.promptRevision) {
        throw new EvolutionCommandConflict();
      }
      const programmeId = this.repository.findProgramme(this.userId)?.programmeId;
      if (programmeId === undefined) throw new EvolutionCommandConflict();
      const presentationId = randomUUID();
      this.repository.recordNudgePresentation({
        programmeId,
        candidateId: input.candidateId,
        promptRevision: input.promptRevision,
        presentationId,
        commandId: input.commandId,
        nowMs,
      });
      return { presentationId };
    });
  }

  recordNudgeFeedback(input: { readonly commandId: string; readonly expectedFeedbackRevision: number; readonly feedback: NudgeFeedbackV1 }) {
    const text = this.sourceEvidence.runFeedback.nudgeFeedbackText(input.feedback);
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([input.expectedFeedbackRevision, text]))
      .digest('hex');
    return this.repository.transact(() => {
      const replay = this.sourceEvidence.runFeedback.findCommand(this.userId, input.commandId);
      if (replay !== null) {
        if (replay.typedKind !== 'NUDGE_FEEDBACK_V1' || replay.fingerprint !== fingerprint) throw new EvolutionCommandConflict();
        return { sourceRevisionId: replay.record.sourceRevisionId };
      }
      const target = this.repository.nudgeFeedbackTarget(this.userId, input.feedback.presentationId);
      const programme = this.repository.findProgramme(this.userId);
      if (target === null || programme === null || !programme.enabled || target.programmeId !== programme.programmeId) {
        throw new EvolutionCommandConflict();
      }
      const previous = target.feedbackRef === null ? null : this.sourceEvidence.readNudgeFeedback(target.feedbackRef);
      if (target.feedbackRef !== null && (previous === null || previous.feedbackId !== input.feedback.feedbackId)) {
        throw new EvolutionCommandConflict();
      }
      const existing = this.sourceEvidence.runFeedback.findNudgeFeedback(this.userId, input.feedback.feedbackId);
      if ((existing?.revisionSeq ?? 0) !== input.expectedFeedbackRevision || (existing?.record.sourceRevisionId ?? null) !== target.feedbackRef)
        throw new EvolutionCommandConflict();
      const sourceId = existing?.record.sourceId ?? this.sourceEvidence.runFeedback.allocateSourceId();
      const captureGrant = this.dataLifecycle.grantUse({
        useKind: 'USER_COMMAND_CAPTURE',
        userId: this.userId,
        scope: exactDataUseScope({ source: sourceId, operation: input.commandId }),
      });
      const source = this.sourceEvidence.runFeedback.record({
        sourceId,
        userId: this.userId,
        commandId: input.commandId,
        text,
        permissionGeneration: captureGrant.generation,
        nudgeFeedbackId: input.feedback.feedbackId,
        expectedFeedbackRevision: input.expectedFeedbackRevision,
        fingerprint,
      });
      this.dataLifecycle.grantUse({
        useKind: 'EVOLUTION_ANALYSIS',
        userId: this.userId,
        scope: exactDataUseScope({ operation: programme.programmeId, source: sourceId }),
      });
      this.repository.attachNudgeFeedback(input.feedback.presentationId, target.feedbackRef, source.record.sourceRevisionId);
      return { sourceRevisionId: source.record.sourceRevisionId };
    });
  }

  listEvaluations(after: { readonly createdAtMs: number; readonly evaluationId: string } | null, limit: number, historyOnly = false) {
    const programme = this.repository.findProgramme(this.userId);
    if (programme === null) return [];
    return this.repository.listEvaluations(programme.programmeId, after, limit, historyOnly);
  }

  evaluationDetail(evaluationId: string, afterOrdinal: number, limit = 5) {
    const evaluation = this.repository.evaluationSummary(this.userId, evaluationId);
    if (evaluation === null) return null;
    const readable = evaluation.validUntilMs > Date.now() && evaluation.state !== 'INVALIDATED' && evaluation.state !== 'CANCELLED';
    const page = this.repository.evaluationJudgmentRows(evaluationId, afterOrdinal, limit + 1);
    const rows = page.slice(0, limit);
    return {
      evaluation: {
        evaluationId: evaluation.evaluationId,
        target: evaluation.target,
        state: evaluation.state,
        mode: evaluation.mode,
        intent: evaluation.intent,
        candidateId: evaluation.candidateId,
        revision: evaluation.revision,
        validityGeneration: evaluation.validityGeneration,
        validUntilMs: evaluation.validUntilMs,
        createdAtMs: evaluation.createdAtMs,
        result: evaluation.resultJson === null ? null : (JSON.parse(evaluation.resultJson) as unknown),
        bundle:
          readable && ['PASS', 'FAIL', 'INSUFFICIENT'].includes(evaluation.state) && evaluation.bundleJson !== null
            ? BehaviorPolicyBundleSchema.parse(JSON.parse(evaluation.bundleJson))
            : null,
        baselineBudgetPercent: readable && ['PASS', 'FAIL', 'INSUFFICIENT'].includes(evaluation.state) ? evaluation.baselineBudgetPercent : null,
      },
      units: rows.map((row) => {
        const paired =
          readable && evaluation.intent !== 'RENEW_ACTIVE' && row.judgmentRef !== null ? this.sourceEvidence.readPairedJudgment(row.judgmentRef) : null;
        const acceptability =
          readable && evaluation.intent === 'RENEW_ACTIVE' && row.judgmentRef !== null ? this.sourceEvidence.readAcceptabilityJudgment(row.judgmentRef) : null;
        const baseline = readable && row.baselineResultJson !== null ? (JSON.parse(row.baselineResultJson) as { content: string }) : null;
        const candidate = readable && row.candidateResultJson !== null ? (JSON.parse(row.candidateResultJson) as { content: string }) : null;
        const retryBaseline =
          readable && row.consumer === 'CG_RETRY' && row.baselineResultJson !== null
            ? (JSON.parse(row.baselineResultJson) as { kind: string; attempts: number | null; latencyMs: number | null })
            : null;
        const retryCandidate =
          readable && row.consumer === 'CG_RETRY' && row.candidateResultJson !== null
            ? (JSON.parse(row.candidateResultJson) as { attempts: number | null; latencyMs: number | null })
            : null;
        const latestJudgment =
          paired !== null
            ? this.sourceEvidence.runFeedback.findPairedJudgment(this.userId, paired.judgmentId)
            : acceptability !== null
              ? this.sourceEvidence.runFeedback.findAcceptabilityJudgment(this.userId, acceptability.judgmentId)
              : null;
        return {
          ordinal: row.ordinal,
          unitId: row.unitId,
          split: row.split,
          consumer: row.consumer,
          retryComparison:
            retryBaseline === null || retryCandidate === null
              ? null
              : {
                  kind: retryBaseline.kind,
                  baselineAttempts: retryBaseline.attempts,
                  candidateAttempts: retryCandidate.attempts,
                  baselineLatencyMs: retryBaseline.latencyMs,
                  candidateLatencyMs: retryCandidate.latencyMs,
                },
          leftContent:
            evaluation.intent === 'RENEW_ACTIVE'
              ? (candidate?.content ?? null)
              : row.leftArm === 'BASELINE'
                ? (baseline?.content ?? null)
                : (candidate?.content ?? null),
          rightContent: row.leftArm === 'BASELINE' ? (candidate?.content ?? null) : (baseline?.content ?? null),
          judgmentId: paired?.judgmentId ?? acceptability?.judgmentId ?? null,
          judgmentRevision: latestJudgment?.record.sourceRevisionId === row.judgmentRef ? latestJudgment.revisionSeq : 0,
          choice: paired?.choice ?? null,
          acceptabilityChoice: acceptability?.choice ?? null,
          candidateSide: ['PASS', 'FAIL', 'INSUFFICIENT'].includes(evaluation.state)
            ? row.leftArm === 'CANDIDATE'
              ? 'LEFT'
              : row.leftArm === 'BASELINE'
                ? 'RIGHT'
                : null
            : null,
        };
      }),
      nextOrdinal: page.length > limit ? rows[rows.length - 1]!.ordinal : null,
    };
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.repository.recoverExpiredScanClaim(nowMs) + this.repository.recoverExpiredEvaluationClaims(nowMs);
  }

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    if (limit < 1) return [];
    this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      if (programme !== null) {
        this.eligibleContextPolicy(nowMs, true);
        this.repository.settleDueShadows(programme.programmeId, nowMs);
        this.repository.expireBehaviorEvaluations(programme.programmeId, nowMs);
        this.suspendChangedCognitionPolicy(programme.programmeId, nowMs);
        this.observeCognitionRetryLoss(programme.programmeId, nowMs);
        this.observeCognitionRetryShadow(programme.programmeId);
        this.observeCognitionGuidanceShadow(programme.programmeId);
        this.repository.settleDueContextObservations(programme.programmeId, nowMs);
        this.repository.settleDueCognitionObservations(programme.programmeId, nowMs);
      }
    });
    const claimToken = randomUUID();
    const leaseUntilMs = nowMs + 30_000;
    const evaluationWorkId = this.repository.claimDueEvaluation(nowMs, claimToken, leaseUntilMs);
    if (evaluationWorkId !== null)
      return [
        {
          ownerId: this.participantId,
          workId: evaluationWorkId,
          claimToken,
          leaseUntilMs,
          deadlineMs: leaseUntilMs,
        },
      ];
    const claimed = this.repository.claimDueScan(nowMs, claimToken, leaseUntilMs);
    return claimed === null
      ? []
      : [
          {
            ownerId: this.participantId,
            workId: claimed.programmeId,
            claimToken,
            leaseUntilMs,
            deadlineMs: leaseUntilMs,
          },
        ];
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    if (claim.workId.startsWith('evaluation:')) {
      return claim.ownerId === this.participantId && this.repository.renewEvaluationClaim(claim.workId, claim.claimToken, leaseUntilMs);
    }
    return claim.ownerId === this.participantId && this.repository.renewScanClaim(claim.workId, claim.claimToken, leaseUntilMs);
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    if (claim.ownerId !== this.participantId || signal.aborted) throw new Error('EVOLUTION_SCAN_CLAIM_INVALID');
    if (claim.workId.startsWith('evaluation:')) {
      this.repository.transact(() => {
        const nowMs = Date.now();
        if (!this.repository.evaluationClaimCurrent(claim.workId, claim.claimToken, nowMs)) {
          throw new Error('EVOLUTION_EVALUATION_CLAIM_STALE');
        }
        const evaluationId = claim.workId.slice('evaluation:'.length);
        if (this.repository.shadowEvaluationIdentity(evaluationId) !== null) {
          this.evaluateContextShadowBatch(evaluationId);
          if (signal.aborted || !this.repository.finishShadowBatch(claim.workId, claim.claimToken, Date.now())) {
            throw new Error('EVOLUTION_SHADOW_CLAIM_STALE');
          }
          const programme = this.repository.findProgramme(this.userId);
          if (programme !== null) this.repository.settleDueShadows(programme.programmeId, Date.now());
          return;
        }
        const result = this.evaluateFrozenContext(evaluationId);
        if (signal.aborted) throw new Error('EVOLUTION_EVALUATION_ABORTED');
        if (!this.repository.finishContextEvaluation(claim.workId, claim.claimToken, result.state, JSON.stringify(result.counts), Date.now()))
          throw new Error('EVOLUTION_EVALUATION_CLAIM_STALE');
      });
      return;
    }
    this.repository.transact(() => {
      const nowMs = Date.now();
      if (!this.repository.scanClaimCurrent(claim.workId, claim.claimToken, nowMs)) throw new Error('EVOLUTION_SCAN_CLAIM_STALE');
      const result = this.scanFeedback(nowMs);
      if (signal.aborted) throw new Error('EVOLUTION_SCAN_ABORTED');
      const nextDueAtMs = result.state === 'CAPACITY_CLEANUP' || (result.scanned === SCAN_PAGE_LIMIT && result.state === 'SCANNED') ? nowMs : nowMs + 60_000;
      if (!this.repository.settleScanClaim(claim.workId, claim.claimToken, nextDueAtMs)) throw new Error('EVOLUTION_SCAN_CLAIM_STALE');
    });
  }

  private evaluateContextShadowBatch(evaluationId: string): void {
    const identity = this.repository.shadowEvaluationIdentity(evaluationId);
    if (identity === null) throw new Error('EVOLUTION_SHADOW_IDENTITY_MISSING');
    if (identity.remote || identity.candidateBudgetPercent === 100) throw new Error('EVOLUTION_SHADOW_LOCAL_POLICY_INVALID');
    for (const unit of this.repository.shadowPendingUnits(evaluationId)) {
      const frame = this.context.samePoolSourceRefs(unit.packId);
      const run = this.agentRuntime.findRun(unit.runId);
      let reason: string | null =
        frame === null || frame.runId !== unit.runId
          ? 'PACK_FRAME_UNAVAILABLE'
          : run === null || this.dataLifecycle.agentRunDeletionBarrier(run.runKey) !== null
            ? 'RUN_UNAVAILABLE'
            : null;
      const dependencies: EvolutionDependency[] = [];
      if (reason === null && frame !== null && run !== null) {
        dependencies.push({ owner: 'CT', refKind: 'PACK', refId: unit.packId, refGeneration: String(frame.expiresAtMs) });
        for (const source of frame.evidenceSources) {
          const access = this.dataLifecycle.checkEligibility({
            useKind: 'EVOLUTION_ANALYSIS',
            userId: this.userId,
            scope: exactDataUseScope({ operation: identity.programmeId, source: source.sourceId, agent: run.agentRegistrationId }),
          });
          if (!access.eligible || access.matchedGrants.length !== 1) {
            reason = 'EVIDENCE_USE_UNAVAILABLE';
            break;
          }
          dependencies.push({ owner: 'SE', refKind: 'SOURCE', refId: source.sourceId, refGeneration: source.sourceRevisionId });
          dependencies.push({
            owner: 'DL',
            refKind: 'GRANT',
            refId: access.matchedGrants[0]!.permissionId,
            refGeneration: String(access.matchedGrants[0]!.generation),
          });
        }
      }
      const compared =
        reason === null
          ? this.context.compareSamePool({
              packId: unit.packId,
              runIds: [unit.runId],
              neededRevisionIds: [],
              irrelevantRevisionIds: [],
              baselineOptionalBudgetPercent: identity.baselineBudgetPercent,
              optionalBudgetPercent: identity.candidateBudgetPercent,
            })
          : null;
      if (reason !== null || compared?.state !== 'READY') {
        const failureReason = reason ?? (compared !== null && compared.state !== 'READY' ? compared.reason : 'INPUT_UNAVAILABLE');
        this.repository.saveContextUnitResult({
          evaluationId,
          ordinal: unit.ordinal,
          baseline: null,
          candidate: null,
          blindLeftArm: null,
          reason: failureReason,
          expiresAtMs: null,
          dependencies: [],
        });
        continue;
      }
      const left =
        createHash('sha256')
          .update(JSON.stringify([evaluationId, unit.unitId]))
          .digest()[0]! %
          2 ===
        0
          ? 'BASELINE'
          : 'CANDIDATE';
      this.repository.saveContextUnitResult({
        evaluationId,
        ordinal: unit.ordinal,
        blindLeftArm: left,
        baseline: JSON.stringify({
          kind: 'LIST_ONLY',
          content: compared.baselineContent,
          revisionIds: compared.baselineRevisionIds,
          ordinaryChars: compared.baselineOrdinaryChars,
        }),
        candidate: JSON.stringify({
          kind: 'LIST_ONLY',
          content: compared.candidateContent,
          revisionIds: compared.candidateRevisionIds,
          ordinaryChars: compared.candidateOrdinaryChars,
        }),
        reason: null,
        expiresAtMs: compared.expiresAtMs,
        dependencies,
      });
    }
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    if (claim.ownerId === this.participantId) {
      if (claim.workId.startsWith('evaluation:')) {
        this.repository.failEvaluationClaim(claim.workId, claim.claimToken, Date.now(), failure.errorCode);
      } else {
        this.repository.failScanClaim(claim.workId, claim.claimToken, Date.now(), failure.errorCode);
      }
    }
  }
}
