import { createHash, randomUUID } from 'node:crypto';
import { exactDataUseScope, exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle-contract.js';
import { BASELINE_BEHAVIOR_BUNDLE, nextBehaviorPolicyBundle } from './behavior-policy.js';
import { EvolutionCommandConflict, EvolutionInputUnavailable } from './evolution-comparison.js';
import { assessNudgeCandidate, assessNudgeRenewal, type NudgeMode, nudgeEvaluationValidityMs } from './evolution-nudge.js';
import type { EvolutionDependency, EvolutionProgramme } from './evolution-persistence-contract.js';
import type { NudgeRenewalEvidence } from './evolution-renewal-contract.js';
import { EvolutionRouteDiscovery } from './evolution-route-discovery.js';
import { BEHAVIOR_POLICY_SLOT } from './evolution-slot.js';

export abstract class EvolutionNudgeDiscovery extends EvolutionRouteDiscovery {
  protected settleNudgeObservations(programmeId: string, nowMs: number): void {
    for (const observation of this.repository.dueNudgeObservations(programmeId, nowMs)) {
      const presentations = this.repository.nudgeObservationPresentations(observation.observationId);
      let better = 0;
      let missed = false;
      for (const presentation of presentations) {
        const feedback = presentation.feedbackRef === null ? null : this.sourceEvidence.readNudgeFeedback(presentation.feedbackRef);
        if (feedback?.presentationId !== presentation.presentationId) continue;
        if (feedback.rating === 'MISSED_NEEDED_PROMPT' && presentation.mode === 'QUIET') {
          const regressed = this.repository.regressNudgeObservation(presentation.presentationId, presentation.feedbackRef!, nowMs);
          if (regressed !== null) this.rollbackAfterRegression(programmeId, regressed, 'NUDGE_MISSED_NEEDED_PROMPT');
          missed = true;
          break;
        }
        if (feedback.rating === (presentation.mode === 'QUIET' ? 'QUIET_BETTER' : 'NORMAL_BETTER')) better += 1;
      }
      if (!missed) this.repository.settleNudgeObservation(observation.observationId, better >= 2, presentations.length, better);
    }
  }

  createNudgeEvaluation(input: { readonly commandId: string; readonly expectedCommandGeneration: number; readonly expectedBaselineRevision: number }): {
    readonly evaluationId: string;
    readonly state: 'PASS';
    readonly workId: null;
  } {
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ ...input, component: 'IMPROVEMENT_NUDGE_V1' }))
      .digest('hex');
    return this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      const receipt = this.repository.commandReceipt(input.commandId);
      if (receipt !== null) {
        if (
          programme === null ||
          receipt.programmeId !== programme.programmeId ||
          receipt.kind !== 'EVALUATION_CREATE' ||
          receipt.fingerprint !== fingerprint ||
          receipt.resultRef === null
        )
          throw new EvolutionCommandConflict();
        return JSON.parse(receipt.resultRef) as { evaluationId: string; state: 'PASS'; workId: null };
      }
      if (
        programme === null ||
        !programme.canLearn ||
        programme.commandGeneration !== input.expectedCommandGeneration ||
        this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT).revision !== input.expectedBaselineRevision
      )
        throw new EvolutionCommandConflict();
      const nowMs = Date.now();
      const evaluationId = this.maybeFreezeNudgeEvaluation(programme, nowMs);
      if (evaluationId === null) throw new EvolutionInputUnavailable();
      const result = { evaluationId, state: 'PASS' as const, workId: null };
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'EVALUATION_CREATE',
        fingerprint,
        resultRef: JSON.stringify(result),
        nowMs,
      });
      return result;
    });
  }

  protected maybeFreezeNudgeEvaluation(programme: EvolutionProgramme, nowMs: number): string | null {
    if (this.repository.openOfflineEvaluation(programme.programmeId) !== null) return null;
    if (this.configurationCatalog.evolutionSettings().nudgeLimit !== 'NORMAL') return null;
    const feedbackFacts = this.repository.nudgeFeedbackFacts(programme.programmeId, nowMs);
    // A candidate requires two training facts and a distinct verification fact.
    if (feedbackFacts.length < 3) return null;
    const policy = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
    if (policy.state === 'SUSPENDED') return null;
    const active = policy.state === 'ACTIVE' ? this.repository.activeBehaviorPolicy(this.userId, nowMs) : null;
    if (policy.state === 'ACTIVE' && (active === null || !this.validEvaluationDependencies(active.evaluationId))) return null;
    const current = active?.bundle.nudge.mode ?? 'NORMAL';
    const proposed = current === 'NORMAL' ? 'QUIET' : 'NORMAL';
    const prior = new Set(this.repository.priorNudgeEvaluationPresentationIds(programme.programmeId));
    const negative = current === 'NORMAL' ? 'TOO_FREQUENT' : 'NORMAL_BETTER';
    const preference = proposed === 'QUIET' ? 'QUIET_BETTER' : 'NORMAL_BETTER';
    const facts = feedbackFacts.flatMap((row) => {
      if (prior.has(row.presentationId) || row.mode !== current || !this.sourceEvidence.isSourceRevisionAvailable(row.sourceId, row.sourceRevisionId))
        return [];
      const feedback = this.sourceEvidence.readNudgeFeedback(row.feedbackRef);
      const grant = exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'EVOLUTION_ANALYSIS',
          userId: this.userId,
          scope: exactDataUseScope({ operation: programme.programmeId, source: row.sourceId }),
        }),
      );
      if (feedback?.presentationId !== row.presentationId || grant === null) return [];
      return [{ ...row, rating: feedback.rating, grant }];
    });
    const training = facts.filter((fact) => fact.rating === negative).slice(0, 2);
    if (training.length !== 2) return null;
    const secondAt = training[1]!.presentedAtMs;
    const validation = facts.find(
      (fact) =>
        fact.presentedAtMs > secondAt &&
        fact.rating === preference &&
        new Date(fact.presentedAtMs).toISOString().slice(0, 10) !== new Date(secondAt).toISOString().slice(0, 10),
    );
    if (validation === undefined) return null;
    const cut = [...training, validation];
    const gate = assessNudgeCandidate(cut, current, proposed);
    if (gate.state !== 'PASS') return null;
    const validUntilMs = Math.min(nowMs + nudgeEvaluationValidityMs(proposed), active?.validUntilMs ?? Number.MAX_SAFE_INTEGER);
    if (validUntilMs <= nowMs) return null;
    const dependencies: EvolutionDependency[] = cut.flatMap((fact) => [
      { owner: 'SE', refKind: 'SOURCE', refId: fact.sourceId, refGeneration: fact.sourceRevisionId },
      { owner: 'DL', refKind: 'GRANT', refId: fact.grant.permissionId, refGeneration: String(fact.grant.generation) },
    ]);
    const evaluationId = randomUUID();
    this.repository.freezeNudgeEvaluation({
      programmeId: programme.programmeId,
      evaluationId,
      candidateId: randomUUID(),
      parentCandidateId: active?.candidateId ?? null,
      baselineEvaluationId: active?.evaluationId ?? null,
      contextQaEvaluationId: active === null ? null : this.repository.contextQaEvaluationId(active.evaluationId),
      baselinePolicyRevision: policy.revision,
      bundle: { ...nextBehaviorPolicyBundle(active?.bundle ?? BASELINE_BEHAVIOR_BUNDLE), nudge: { mode: proposed } },
      nowMs,
      validUntilMs,
      restoreEpoch: this.repository.currentRestoreEpoch(),
      units: cut.map((fact, index) => ({
        presentationId: fact.presentationId,
        groupId: new Date(fact.presentedAtMs).toISOString().slice(0, 10),
        split: index < 2 ? 'TRAINING' : 'VERIFICATION',
        feedbackRef: fact.feedbackRef,
      })),
      dependencies,
    });
    return evaluationId;
  }

  protected nudgeRenewalEvidence(
    programmeId: string,
    candidateId: string,
    evaluationId: string,
    mode: NudgeMode,
    startedAtMs: number,
    nowMs: number,
  ): NudgeRenewalEvidence | null {
    const originalTraining = this.repository.nudgeTrainingFacts(candidateId);
    if (originalTraining.length !== 2) return null;
    const prior = new Set(this.repository.priorNudgeEvaluationPresentationIds(programmeId));
    const rows = this.repository
      .nudgeFeedbackFacts(programmeId, nowMs)
      .filter((row) => row.policyEvaluationId === evaluationId && row.presentedAtMs >= startedAtMs && row.mode === mode && !prior.has(row.presentationId));
    if (rows.length < 3) return null;
    const facts = rows.map((row) => {
      const feedback = this.sourceEvidence.readNudgeFeedback(row.feedbackRef);
      return { ...row, rating: feedback?.presentationId === row.presentationId ? feedback.rating : ('UNKNOWN' as const) };
    });
    if (
      facts.some(
        (fact) =>
          fact.rating === 'MISSED_NEEDED_PROMPT' ||
          fact.rating === 'TOO_FREQUENT' ||
          fact.rating === 'BOTH_BAD' ||
          fact.rating === (mode === 'QUIET' ? 'NORMAL_BETTER' : 'QUIET_BETTER'),
      )
    )
      return null;
    const cut = facts.filter((fact) => fact.rating === 'USEFUL' || fact.rating === (mode === 'QUIET' ? 'QUIET_BETTER' : 'NORMAL_BETTER')).slice(0, 3);
    if (assessNudgeRenewal(cut, mode).state !== 'PASS') return null;
    const dependencies: EvolutionDependency[] = [];
    const eligible = [...originalTraining, ...cut].every((row) => {
      if (!this.sourceEvidence.isSourceRevisionAvailable(row.sourceId, row.sourceRevisionId)) return false;
      const grant = exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'EVOLUTION_ANALYSIS',
          userId: this.userId,
          scope: exactDataUseScope({ operation: programmeId, source: row.sourceId }),
        }),
      );
      if (grant === null) return false;
      dependencies.push(
        { owner: 'SE', refKind: 'SOURCE', refId: row.sourceId, refGeneration: row.sourceRevisionId },
        { owner: 'DL', refKind: 'GRANT', refId: grant.permissionId, refGeneration: String(grant.generation) },
      );
      return true;
    });
    if (!eligible) return null;
    return {
      validUntilMs: nowMs + nudgeEvaluationValidityMs(mode),
      units: cut.map((fact) => ({
        presentationId: fact.presentationId,
        groupId: new Date(fact.presentedAtMs).toISOString().slice(0, 10),
        feedbackRef: fact.feedbackRef,
      })),
      dependencies: [...new Map(dependencies.map((dependency) => [JSON.stringify(dependency), dependency])).values()],
    };
  }

  protected nudgeRequalificationEvidence(
    programmeId: string,
    candidateId: string,
    mode: NudgeMode,
    suspendedAtMs: number,
    nowMs: number,
  ): NudgeRenewalEvidence | null {
    if (mode !== 'QUIET' || this.configurationCatalog.evolutionSettings().nudgeLimit !== 'NORMAL') return null;
    const originalTraining = this.repository.nudgeTrainingFacts(candidateId);
    if (originalTraining.length !== 2) return null;
    const prior = new Set(this.repository.priorNudgeEvaluationPresentationIds(programmeId));
    const rows = this.repository
      .nudgeFeedbackFacts(programmeId, nowMs)
      .filter((row) => row.policyEvaluationId === null && row.presentedAtMs >= suspendedAtMs && row.mode === 'NORMAL' && !prior.has(row.presentationId));
    const training = rows.filter((row) => this.sourceEvidence.readNudgeFeedback(row.feedbackRef)?.rating === 'TOO_FREQUENT').slice(0, 2);
    const validation = rows.find(
      (row) =>
        training.length === 2 &&
        row.presentedAtMs > training[1]!.presentedAtMs &&
        this.sourceEvidence.readNudgeFeedback(row.feedbackRef)?.rating === 'QUIET_BETTER',
    );
    if (training.length !== 2 || validation === undefined) return null;
    const cut = [...training, validation];
    if (
      assessNudgeCandidate(
        cut.map((row) => ({
          presentationId: row.presentationId,
          presentedAtMs: row.presentedAtMs,
          mode: row.mode,
          rating: this.sourceEvidence.readNudgeFeedback(row.feedbackRef)?.rating ?? 'UNKNOWN',
        })),
        'NORMAL',
        mode,
      ).state !== 'PASS'
    )
      return null;
    const dependencies: EvolutionDependency[] = [];
    for (const row of [...originalTraining, ...cut]) {
      if (!this.sourceEvidence.isSourceRevisionAvailable(row.sourceId, row.sourceRevisionId)) return null;
      const grant = exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'EVOLUTION_ANALYSIS',
          userId: this.userId,
          scope: exactDataUseScope({ operation: programmeId, source: row.sourceId }),
        }),
      );
      if (grant === null) return null;
      dependencies.push(
        { owner: 'SE', refKind: 'SOURCE', refId: row.sourceId, refGeneration: row.sourceRevisionId },
        { owner: 'DL', refKind: 'GRANT', refId: grant.permissionId, refGeneration: String(grant.generation) },
      );
    }
    return {
      validUntilMs: nowMs + nudgeEvaluationValidityMs(mode),
      units: cut.map((row) => ({
        presentationId: row.presentationId,
        groupId: new Date(row.presentedAtMs).toISOString().slice(0, 10),
        feedbackRef: row.feedbackRef,
      })),
      dependencies: [...new Map(dependencies.map((dependency) => [JSON.stringify(dependency), dependency])).values()],
    };
  }
}
