import { randomUUID } from 'node:crypto';
import type { EvolutionDependency, EvolutionProgramme, EvolutionRepository } from './evolution-persistence-contract.js';
import { BASELINE_BEHAVIOR_BUNDLE } from './behavior-policy.js';
import { SIGNAL_RETENTION_MS, EvolutionCommandConflict } from './evolution-comparison.js';
import { EvolutionDiscovery } from './evolution-discovery.js';

export class EvolutionRequalificationWork extends EvolutionDiscovery {
  protected freezeSuspendedBundleRequalification(programme: EvolutionProgramme, policy: ReturnType<EvolutionRepository['policyState']>, nowMs: number): string {
    if (policy.state !== 'SUSPENDED' || policy.activeCandidateId === null || policy.activeEvaluationId === null) throw new EvolutionCommandConflict();
    if (this.scanFeedback(nowMs, false).state !== 'SCANNED') throw new EvolutionCommandConflict();
    const bundle = this.repository.candidateBundle(policy.activeCandidateId);
    if (bundle === null) throw new EvolutionCommandConflict();
    const contextChanged = JSON.stringify(bundle.context) !== JSON.stringify(BASELINE_BEHAVIOR_BUNDLE.context);
    const cognitionChanged = bundle.cognition.guidanceText !== '' || bundle.cognition.maxRetryRounds !== null;
    const routeChanged = bundle.llm.profileRef !== null;
    const cognition = cognitionChanged ? this.cognitionRequalificationEvidence(programme, policy.activeCandidateId, bundle, policy.updatedAtMs, nowMs) : null;
    if (cognitionChanged && cognition === null) throw new EvolutionCommandConflict();
    const evaluationId = randomUUID();
    if (!contextChanged) {
      if (cognition === null) throw new EvolutionCommandConflict();
      const route = routeChanged
        ? this.modelRouteRequalificationEvidence(programme, policy.activeCandidateId, bundle.llm.profileRef!, policy.updatedAtMs, nowMs, new Set())
        : null;
      if (routeChanged && route === null) throw new EvolutionCommandConflict();
      if (route === null) {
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
        this.repository.freezeContextRequalification({
          evaluationId,
          programmeId: programme.programmeId,
          candidateId: policy.activeCandidateId,
          suspendedEvaluationId: policy.activeEvaluationId,
          policyRevision: policy.revision,
          nowMs,
          restoreEpoch: this.repository.currentRestoreEpoch(),
          validUntilMs: Math.min(cognition.validUntilMs, route.validUntilMs),
          units: [],
          dependencies: [...cognition.dependencies, ...route.dependencies],
          remote: false,
          cognition,
          route: route.route,
        });
      }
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
      const route = routeChanged
        ? this.modelRouteRequalificationEvidence(
            programme,
            policy.activeCandidateId,
            bundle.llm.profileRef!,
            policy.updatedAtMs,
            nowMs,
            new Set(cut.units.flatMap((unit) => unit.runIds)),
          )
        : null;
      if (routeChanged && route === null) throw new EvolutionCommandConflict();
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
      for (const dependency of [...asset.dependencies, ...freshDependencies, ...(cognition?.dependencies ?? []), ...(route?.dependencies ?? [])])
        dependencies.set(JSON.stringify(dependency), dependency);
      if (dependencies.size > 1_000 || cut.units.length + (cognition?.units.length ?? 0) + (route?.route.units.length ?? 0) > 100)
        throw new EvolutionCommandConflict();
      const validUntilMs = Math.min(
        nowMs + SIGNAL_RETENTION_MS,
        asset.expiresAtMs,
        cognition?.validUntilMs ?? Number.MAX_SAFE_INTEGER,
        route?.validUntilMs ?? Number.MAX_SAFE_INTEGER,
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
        ...(route === null ? {} : { route: route.route }),
      });
    }
    return evaluationId;
  }
}
