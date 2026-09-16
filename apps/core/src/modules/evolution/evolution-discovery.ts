import { createHash, randomUUID } from 'node:crypto';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest, type BehaviorPolicyBundle } from './behavior-policy.js';
import type { EvolutionProgramme, FrozenContextEvaluationUnit, EvolutionDependency, EvolutionRepository } from './evolution-persistence-contract.js';
import { SIGNAL_RETENTION_MS, EvolutionCommandConflict, EvolutionComparison } from './evolution-comparison.js';

export const SCAN_PAGE_LIMIT = 100;
const SIGNAL_LIMIT = 1_000;

export class EvolutionDiscovery extends EvolutionComparison {
  configure(input: { readonly commandId: string; readonly expectedRevision: number; readonly enabled: boolean; readonly remoteAttemptBudget: number }): number {
    if (
      !Number.isSafeInteger(input.expectedRevision) ||
      input.expectedRevision < 0 ||
      !Number.isSafeInteger(input.remoteAttemptBudget) ||
      input.remoteAttemptBudget < 0 ||
      input.remoteAttemptBudget > 20 ||
      input.commandId.length === 0 ||
      (!input.enabled && input.remoteAttemptBudget !== 0)
    )
      throw new EvolutionCommandConflict();
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          expectedRevision: input.expectedRevision,
          enabled: input.enabled,
          remoteAttemptBudget: input.remoteAttemptBudget,
        }),
      )
      .digest('hex');
    return this.repository.transact(() => {
      const replay = this.repository.commandReceipt(input.commandId);
      if (replay !== null) {
        if (
          replay.kind !== 'CONFIGURE' ||
          replay.fingerprint !== fingerprint ||
          replay.programmeId !== this.repository.findProgramme(this.userId)?.programmeId
        ) {
          throw new EvolutionCommandConflict();
        }
        return Number(replay.resultRef);
      }
      const existingProgramme = this.repository.findProgramme(this.userId);
      const safetyReplay = existingProgramme === null ? null : this.repository.safetyReceipt(existingProgramme.programmeId, input.commandId);
      if (safetyReplay !== null) {
        if (input.enabled || safetyReplay.fingerprint !== fingerprint) throw new EvolutionCommandConflict();
        return safetyReplay.revision;
      }
      const nowMs = Date.now();
      const programme = existingProgramme ?? this.repository.createProgramme(this.userId, randomUUID(), nowMs);
      if (programme.revision !== input.expectedRevision) throw new EvolutionCommandConflict();
      this.configurationCatalog.configureEvolution({ enabled: input.enabled, remoteAttemptBudget: input.remoteAttemptBudget });
      const revision = this.repository.configureProgramme({
        programmeId: programme.programmeId,
        expectedRevision: input.expectedRevision,
        enabled: input.enabled,
        safetyCommandId: input.enabled ? null : input.commandId,
        safetyFingerprint: input.enabled ? null : fingerprint,
        nowMs,
      });
      if (input.enabled) {
        this.repository.recordCommand({
          commandId: input.commandId,
          programmeId: programme.programmeId,
          kind: 'CONFIGURE',
          fingerprint,
          resultRef: String(revision),
          nowMs,
        });
      }
      return revision;
    });
  }

  scanFeedback(nowMs: number): {
    readonly scanned: number;
    readonly inserted: number;
    readonly cursor: number;
    readonly state: 'DISABLED' | 'PERMISSION_REQUIRED' | 'SCANNED' | 'SIGNAL_LIMIT' | 'CAPACITY_CLEANUP' | 'CAPACITY_BLOCKED';
  } {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('EVOLUTION_SCAN_TIME_INVALID');
    return this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      if (programme === null || !programme.enabled) return { scanned: 0, inserted: 0, cursor: programme?.scanSeSeq ?? 0, state: 'DISABLED' };
      this.repository.expireContextEvaluations(programme.programmeId, nowMs);
      this.repository.settleDueContextObservations(programme.programmeId, nowMs);
      const grants = this.dataLifecycle
        .listCurrentGrantedGrants('EVOLUTION_ANALYSIS', this.userId)
        .filter((grant) => grant.scope.operation.mode === 'EXACT' && grant.scope.operation.value === programme.programmeId);
      const grantDigest = createHash('sha256')
        .update(
          JSON.stringify(grants.map((grant) => [grant.permissionId, grant.generation]).sort((left, right) => String(left[0]).localeCompare(String(right[0])))),
        )
        .digest('hex');
      if (grants.length === 0) {
        if (programme.scanGrantDigest !== grantDigest) this.prepareScan(programme, grantDigest);
        return { scanned: 0, inserted: 0, cursor: programme.scanGrantDigest === grantDigest ? programme.scanSeSeq : 0, state: 'PERMISSION_REQUIRED' };
      }
      const cursor = this.prepareScan(programme, grantDigest);
      const facts = this.sourceEvidence.readEvolutionFeedbackHeaders(cursor, SCAN_PAGE_LIMIT);
      let scanned = 0;
      let inserted = 0;
      let nextCursor = cursor;
      this.repository.deleteExpiredSignals(programme.programmeId, nowMs, SCAN_PAGE_LIMIT);
      let signalCount = this.repository.countSignals(programme.programmeId);
      for (const fact of facts) {
        const previousCursor = nextCursor;
        scanned += 1;
        nextCursor = fact.acceptedSeq;
        if (fact.typedKind !== 'TASK_OUTCOME_V1' || fact.createdAtMs + SIGNAL_RETENTION_MS <= nowMs) continue;
        const links = this.agentRuntime.feedback.findLinks(fact.commandId);
        if (
          links.length < 1 ||
          links.length > 20 ||
          links.some(
            (link) => link.sourceId !== fact.sourceId || link.sourceRevisionId !== fact.sourceRevisionId || link.evidenceSpanId !== fact.evidenceSpanId,
          )
        )
          continue;
        const runs = links.map((link) => this.agentRuntime.findRun(link.runId));
        if (runs.some((run) => run === null || run.nativeSessionId.length === 0)) continue;
        const exactRuns = runs.filter((run): run is NonNullable<typeof run> => run !== null);
        if (
          !exactRuns.every(
            (run) =>
              this.dataLifecycle.checkEligibility({
                useKind: 'EVOLUTION_ANALYSIS',
                userId: this.userId,
                scope: exactDataUseScope({ operation: programme.programmeId, source: fact.sourceId, agent: run.agentRegistrationId }),
              }).eligible,
          )
        )
          continue;
        const feedback = this.sourceEvidence.readEvolutionFeedback(fact.commandId);
        if (feedback === null || feedback.runIds.length !== links.length || feedback.runIds.some((runId) => !links.some((link) => link.runId === runId)))
          continue;
        const reasons = feedback.reasonCodes.filter((reason) => reason === 'IRRELEVANT_CONTEXT' || reason === 'TOO_LONG');
        const oldSignals = this.repository.countSignalsForFeedback(programme.programmeId, feedback.feedbackId);
        if (signalCount - oldSignals + reasons.length > SIGNAL_LIMIT) {
          this.repository.advanceScan(programme.programmeId, previousCursor, nowMs);
          return { scanned: scanned - 1, inserted, cursor: previousCursor, state: 'SIGNAL_LIMIT' };
        }
        signalCount -= this.repository.deleteSignalsForFeedback(programme.programmeId, feedback.feedbackId);
        if (reasons.length === 0) continue;
        for (const reason of reasons) {
          const created = this.repository.insertSignal({
            programmeId: programme.programmeId,
            sourceId: fact.sourceId,
            sourceRef: fact.commandId,
            sourceVersion: fact.sourceRevisionId,
            kind: reason,
            feedbackId: feedback.feedbackId,
            observedAtMs: fact.createdAtMs,
            receivedAtMs: nowMs,
            expiresAtMs: fact.createdAtMs + SIGNAL_RETENTION_MS,
          });
          if (created) {
            inserted += 1;
            signalCount += 1;
          }
        }
      }
      this.repository.advanceScan(programme.programmeId, nextCursor, nowMs);
      const capacity = this.repository.reclaimEvaluationHistoryQuantum(100);
      if (capacity !== 'SPACE') {
        this.repository.setScanError(programme.programmeId, capacity === 'BLOCKED' ? 'EVOLUTION_EVALUATION_CAPACITY' : null);
        return { scanned, inserted, cursor: nextCursor, state: capacity === 'BLOCKED' ? 'CAPACITY_BLOCKED' : 'CAPACITY_CLEANUP' };
      }
      this.repository.setScanError(programme.programmeId, null);
      this.maybeFreezeContextEvaluation(programme, nowMs);
      return { scanned, inserted, cursor: nextCursor, state: 'SCANNED' };
    });
  }

  private maybeFreezeContextEvaluation(programme: EvolutionProgramme, nowMs: number): string | null {
    if (!this.context.listOnlyByUserChoice()) return null;
    const day = new Date(nowMs).toISOString().slice(0, 10);
    if (this.repository.openOfflineEvaluation(programme.programmeId) !== null) return null;
    const policy = this.repository.policyState(programme.programmeId);
    if (policy.state === 'SUSPENDED') return null;
    const active = policy.state === 'ACTIVE' ? this.repository.activeContextPolicy(this.userId, nowMs) : null;
    if (policy.state === 'ACTIVE' && active === null) return null;
    if (active !== null && active.validUntilMs - nowMs <= 7 * 86_400_000) {
      return this.maybeFreezeContextRenewal(programme, policy, active, nowMs);
    }
    if (programme.lastAnalysisDay === day) return null;
    const baseline = {
      candidateId: active?.candidateId ?? null,
      evaluationId: active?.evaluationId ?? null,
      budgetPercent: active?.optionalBudgetPercent ?? 100,
      policyRevision: policy.revision,
    } as const;
    const cut = this.contextCutPreview(nowMs, new Set(this.repository.priorContextVerificationRunIds(programme.programmeId)), baseline.evaluationId);
    if (cut.state !== 'READY') return null;
    const priorRuns = new Set(this.repository.latestContextEvaluationRunIds(programme.programmeId));
    if (cut.units.filter((unit) => unit.runIds.every((runId) => !priorRuns.has(runId))).length < 3) return null;
    const dependencies = this.contextFeedbackDependencies(cut.units, programme.programmeId);
    if (dependencies === null) return null;
    const validUntilMs = Math.min(nowMs + SIGNAL_RETENTION_MS, ...cut.units.map((unit) => unit.expiresAtMs));
    if (validUntilMs <= nowMs) return null;
    const evaluationId = randomUUID();
    this.repository.freezeContextEvaluation({
      evaluationId,
      programmeId: programme.programmeId,
      nowMs,
      validUntilMs,
      restoreEpoch: this.repository.currentRestoreEpoch(),
      analysisDay: day,
      baseline,
      units: cut.units,
      dependencies,
    });
    this.proposeContextCandidate(evaluationId, programme.programmeId, validUntilMs, nowMs);
    return evaluationId;
  }

  protected contextFeedbackDependencies(units: readonly FrozenContextEvaluationUnit[], programmeId: string): EvolutionDependency[] | null {
    const dependencies = new Map<string, EvolutionDependency>();
    const add = (dependency: EvolutionDependency) => dependencies.set(JSON.stringify(dependency), dependency);
    for (const unit of units) {
      for (const feedbackRef of unit.feedbackRefs) {
        const header = this.sourceEvidence.readEvolutionFeedbackHeader(feedbackRef.sourceRef);
        if (header === null || header.sourceRevisionId !== feedbackRef.sourceVersion) return null;
        add({ owner: 'SE', refKind: 'SOURCE', refId: header.sourceId, refGeneration: header.sourceRevisionId });
        for (const runId of unit.runIds) {
          const run = this.agentRuntime.findRun(runId);
          if (run === null || this.dataLifecycle.agentRunDeletionBarrier(run.runKey) !== null) return null;
          const eligibility = this.dataLifecycle.checkEligibility({
            useKind: 'EVOLUTION_ANALYSIS',
            userId: this.userId,
            scope: exactDataUseScope({ operation: programmeId, source: header.sourceId, agent: run.agentRegistrationId }),
          });
          if (!eligibility.eligible || eligibility.matchedGrants.length !== 1) return null;
          const grant = eligibility.matchedGrants[0]!;
          add({ owner: 'AR', refKind: 'RUN', refId: runId, refGeneration: '1' });
          add({ owner: 'DL', refKind: 'GRANT', refId: grant.permissionId, refGeneration: String(grant.generation) });
        }
      }
    }
    return [...dependencies.values()];
  }

  private maybeFreezeContextRenewal(
    programme: EvolutionProgramme,
    policy: ReturnType<EvolutionRepository['policyState']>,
    active: NonNullable<ReturnType<EvolutionRepository['activeContextPolicy']>>,
    nowMs: number,
  ): string | null {
    if (this.repository.hasContextRenewal(active.evaluationId) || !this.validEvaluationDependencies(active.evaluationId)) return null;
    const startedAtMs = this.repository.activeContextObservationStartedAt(active.evaluationId);
    if (startedAtMs === null) return null;
    const excluded = new Set([
      ...this.repository.priorContextVerificationRunIds(programme.programmeId),
      ...this.repository.latestContextEvaluationRunIds(programme.programmeId),
    ]);
    const cut = this.contextCutPreview(nowMs, excluded, active.evaluationId);
    if (cut.state !== 'READY') return null;
    const units = cut.units.filter((unit) => unit.observedAtMs >= startedAtMs).map((unit): FrozenContextEvaluationUnit => ({ ...unit, split: 'VERIFICATION' }));
    if (units.length < 12 || new Set(units.map((unit) => unit.groupId)).size < 3) return null;
    const dependencies = this.contextFeedbackDependencies(units, programme.programmeId);
    if (dependencies === null) return null;
    const asset = this.contextAssetSupport(programme.programmeId, active.candidateId, active.optionalBudgetPercent);
    if (asset === null) return null;
    const validUntilMs = Math.min(nowMs + SIGNAL_RETENTION_MS, ...cut.units.map((unit) => unit.expiresAtMs), asset.expiresAtMs);
    if (validUntilMs <= nowMs) return null;
    const allDependencies = new Map<string, EvolutionDependency>();
    for (const dependency of [...dependencies, ...asset.dependencies]) allDependencies.set(JSON.stringify(dependency), dependency);
    const evaluationId = randomUUID();
    this.repository.freezeContextRenewal({
      evaluationId,
      programmeId: programme.programmeId,
      candidateId: active.candidateId,
      nowMs,
      validUntilMs,
      restoreEpoch: this.repository.currentRestoreEpoch(),
      baseline: {
        candidateId: active.candidateId,
        evaluationId: active.evaluationId,
        budgetPercent: active.optionalBudgetPercent,
        policyRevision: policy.revision,
      },
      units,
      dependencies: [...allDependencies.values()],
    });
    return evaluationId;
  }

  protected contextAssetSupport(
    programmeId: string,
    candidateId: string,
    candidateBudget: 75 | 50,
  ): {
    readonly dependencies: readonly EvolutionDependency[];
    readonly expiresAtMs: number;
  } | null {
    const trainingEvaluationId = this.repository.candidateTrainingEvaluationId(candidateId);
    if (trainingEvaluationId === null) return null;
    const trainingSummary = this.repository.evaluationSummary(this.userId, trainingEvaluationId);
    if (trainingSummary?.baselineBudgetPercent !== 100 && trainingSummary?.baselineBudgetPercent !== 75) return null;
    const training = this.repository.trainingContextUnits(trainingEvaluationId);
    if (training.length < 8) return null;
    const trainingDependencies = this.contextFeedbackDependencies(training, programmeId);
    if (trainingDependencies === null) return null;
    const dependencies = new Map<string, EvolutionDependency>();
    const add = (dependency: EvolutionDependency) => dependencies.set(JSON.stringify(dependency), dependency);
    for (const dependency of trainingDependencies) add(dependency);
    let expiresAtMs = Number.MAX_SAFE_INTEGER;
    for (const unit of training) {
      const compared = this.compareContextUnit(unit, programmeId, trainingSummary.baselineBudgetPercent, candidateBudget);
      if (compared.state !== 'READY') return null;
      expiresAtMs = Math.min(expiresAtMs, compared.result.expiresAtMs);
      add({ owner: 'CT', refKind: 'PACK', refId: compared.packId, refGeneration: String(compared.result.expiresAtMs) });
      for (const source of compared.result.evidenceSources) {
        add({ owner: 'SE', refKind: 'SOURCE', refId: source.sourceId, refGeneration: source.sourceRevisionId });
        for (const runId of unit.runIds) {
          const run = this.agentRuntime.findRun(runId);
          if (run === null) return null;
          const access = this.dataLifecycle.checkEligibility({
            useKind: 'EVOLUTION_ANALYSIS',
            userId: this.userId,
            scope: exactDataUseScope({ operation: programmeId, source: source.sourceId, agent: run.agentRegistrationId }),
          });
          if (!access.eligible || access.matchedGrants.length !== 1) return null;
          const grant = access.matchedGrants[0]!;
          add({ owner: 'DL', refKind: 'GRANT', refId: grant.permissionId, refGeneration: String(grant.generation) });
        }
      }
    }
    return { dependencies: [...dependencies.values()], expiresAtMs };
  }

  private proposeContextCandidate(evaluationId: string, programmeId: string, validUntilMs: number, nowMs: number): void {
    const baseline = this.repository.contextBaseline(evaluationId);
    const nextBudget = baseline.budgetPercent === 100 ? 75 : baseline.budgetPercent === 75 ? 50 : null;
    if (nextBudget === null) {
      this.repository.settleContextProposal({
        evaluationId,
        programmeId,
        candidateId: null,
        bundleJson: null,
        payloadDigest: null,
        parentCandidateId: baseline.candidateId,
        validUntilMs,
        reasonCode: 'NO_ADJACENT_CONTEXT_BUDGET',
        nowMs,
      });
      return;
    }
    const training = this.repository.trainingContextUnits(evaluationId);
    const issueGroups = new Set<string>();
    let issueUnits = 0;
    let baselineChars = 0;
    let candidateChars = 0;
    let processed = 0;
    let reasonCode = 'TRAINING_INPUT_UNAVAILABLE';
    for (const unit of training) {
      const compared = this.compareContextUnit(unit, programmeId, baseline.budgetPercent, nextBudget);
      if (compared.state !== 'READY') {
        reasonCode = compared.reason;
        break;
      }
      if (compared.result.droppedIrrelevantCount > 0) {
        issueUnits += 1;
        issueGroups.add(unit.groupId);
      }
      baselineChars += compared.result.baselineOrdinaryChars;
      candidateChars += compared.result.candidateOrdinaryChars;
      processed += 1;
      reasonCode = 'INSUFFICIENT_TRAINING_SIGNAL';
    }
    if (
      training.length < 8 ||
      processed !== training.length ||
      baselineChars === 0 ||
      issueUnits < 3 ||
      issueGroups.size < 2 ||
      candidateChars > baselineChars * 0.9
    ) {
      this.repository.settleContextProposal({
        evaluationId,
        programmeId,
        candidateId: null,
        bundleJson: null,
        payloadDigest: null,
        parentCandidateId: baseline.candidateId,
        validUntilMs,
        reasonCode,
        nowMs,
      });
      return;
    }
    const bundle: BehaviorPolicyBundle = {
      ...BASELINE_BEHAVIOR_BUNDLE,
      context: { ...BASELINE_BEHAVIOR_BUNDLE.context, optionalBudgetPercent: nextBudget },
    };
    this.repository.settleContextProposal({
      evaluationId,
      programmeId,
      candidateId: randomUUID(),
      bundleJson: JSON.stringify(bundle),
      payloadDigest: behaviorPolicyDigest(bundle),
      validUntilMs,
      parentCandidateId: baseline.candidateId,
      reasonCode: 'CONTEXT_OPTIONAL_BUDGET',
      nowMs,
    });
  }
}
