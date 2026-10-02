import { BEHAVIOR_POLICY_SLOT } from './evolution-slot.js';
import { createHash, randomUUID } from 'node:crypto';
import { exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { cognitionRetryProfileDigest } from './cognition-retry-comparison.js';
import { freezeCognitionGroupedCut } from './cognition-grouped-cut.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { BASELINE_BEHAVIOR_BUNDLE, BehaviorPolicyBundleSchema, changesOnlyTarget, nextBehaviorPolicyBundle } from './behavior-policy.js';
import type { EvolutionProgramme, FrozenContextEvaluationUnit, EvolutionDependency, EvolutionRepository } from './evolution-persistence-contract.js';
import { SIGNAL_RETENTION_MS, EvolutionCommandConflict, EvolutionInputUnavailable } from './evolution-comparison.js';
import { EvolutionCognitionDiscovery } from './evolution-cognition-discovery.js';

export abstract class EvolutionRouteDiscovery extends EvolutionCognitionDiscovery {
  abstract scanFeedback(nowMs: number, freezeEvaluation?: boolean): { readonly state: string };
  protected abstract maybeFreezeContextRenewal(
    programme: EvolutionProgramme,
    policy: ReturnType<EvolutionRepository['policyState']>,
    active: NonNullable<ReturnType<EvolutionRepository['activeContextPolicy']>>,
    nowMs: number,
  ): string | null;
  createModelRouteEvaluation(
    input: {
      readonly commandId: string;
      readonly expectedCommandGeneration: number;
      readonly expectedBaselineRevision: number;
    } & (
      | { readonly intent: 'NEW_CANDIDATE'; readonly profileId: string }
      | { readonly intent: 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED'; readonly candidateId: string }
    ),
  ): { readonly evaluationId: string; readonly state: 'QUEUED'; readonly workId: string } {
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ ...input, component: 'SAPILUME_LLM_ROUTE_V1' }))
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
        return JSON.parse(receipt.resultRef) as { evaluationId: string; state: 'QUEUED'; workId: string };
      }
      if (
        programme === null ||
        !programme.canLearn ||
        programme.commandGeneration !== input.expectedCommandGeneration ||
        this.repository.openOfflineEvaluation(programme.programmeId) !== null ||
        this.cognition === undefined ||
        this.modelRouteUserControl === undefined
      )
        throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
      if (
        policy.revision !== input.expectedBaselineRevision ||
        (input.intent === 'REQUALIFY_SUSPENDED'
          ? policy.state !== 'SUSPENDED' || policy.activeCandidateId !== input.candidateId || policy.activeEvaluationId === null
          : policy.state === 'SUSPENDED')
      )
        throw new EvolutionCommandConflict();
      const nowMs = Date.now();
      const activePolicy = policy.state === 'ACTIVE' ? this.repository.activeBehaviorPolicy(this.userId, nowMs) : null;
      if (policy.state === 'ACTIVE' && activePolicy === null) throw new EvolutionCommandConflict();
      const baselineBundle = activePolicy?.bundle ?? BASELINE_BEHAVIOR_BUNDLE;
      if (
        input.intent === 'RENEW_ACTIVE' &&
        (activePolicy?.candidateId !== input.candidateId || activePolicy.validUntilMs - nowMs > 7 * 86_400_000 || baselineBundle.llm.profileRef === null)
      )
        throw new EvolutionCommandConflict();
      if (
        input.intent === 'RENEW_ACTIVE' &&
        activePolicy !== null &&
        (JSON.stringify(baselineBundle.context) !== JSON.stringify(BASELINE_BEHAVIOR_BUNDLE.context) ||
          baselineBundle.cognition.guidanceText !== '' ||
          baselineBundle.cognition.maxRetryRounds !== null ||
          this.repository.hasNudgeLineage(activePolicy.candidateId))
      ) {
        const contextPolicy = this.repository.activeContextPolicy(this.userId, nowMs);
        if (contextPolicy === null) throw new EvolutionInputUnavailable();
        if (this.scanFeedback(nowMs, false).state !== 'SCANNED') throw new EvolutionInputUnavailable();
        const evaluationId = this.maybeFreezeContextRenewal(programme, policy, contextPolicy, nowMs);
        if (evaluationId === null) throw new EvolutionInputUnavailable();
        const result = { evaluationId, state: 'QUEUED' as const, workId: `evaluation:${evaluationId}` };
        this.repository.recordCommand({
          commandId: input.commandId,
          programmeId: programme.programmeId,
          kind: 'EVALUATION_CREATE',
          fingerprint,
          resultRef: JSON.stringify(result),
          nowMs,
        });
        return result;
      }
      const requalifiedBundle = input.intent === 'REQUALIFY_SUSPENDED' ? this.repository.candidateBundle(input.candidateId) : null;
      const profileId =
        input.intent === 'NEW_CANDIDATE'
          ? input.profileId
          : input.intent === 'RENEW_ACTIVE'
            ? baselineBundle.llm.profileRef!
            : requalifiedBundle?.llm.profileRef;
      if (
        profileId === null ||
        profileId === undefined ||
        (input.intent === 'REQUALIFY_SUSPENDED' &&
          (requalifiedBundle === null ||
            JSON.stringify(requalifiedBundle.context) !== JSON.stringify(BASELINE_BEHAVIOR_BUNDLE.context) ||
            requalifiedBundle.cognition.guidanceText !== '' ||
            requalifiedBundle.cognition.maxRetryRounds !== null ||
            requalifiedBundle.nudge.mode !== 'NORMAL'))
      )
        throw new EvolutionCommandConflict();
      const candidateBundle =
        input.intent === 'REQUALIFY_SUSPENDED'
          ? nextBehaviorPolicyBundle(requalifiedBundle!)
          : BehaviorPolicyBundleSchema.parse({ ...nextBehaviorPolicyBundle(baselineBundle), llm: { profileRef: profileId } });
      if (input.intent === 'NEW_CANDIDATE' && !changesOnlyTarget(baselineBundle, candidateBundle, 'SAPILUME_LLM_ROUTE_V1'))
        throw new EvolutionCommandConflict();
      const profiles = this.modelRouteUserControl.listCognitionModelProfiles();
      const active = profiles.find((profile) => profile.role === 'LLM' && profile.state === 'active');
      const candidate = profiles.find(
        (profile) => profile.profileId === profileId && profile.role === 'LLM' && profile.state === (input.intent === 'RENEW_ACTIVE' ? 'active' : 'verified'),
      );
      if (active === undefined || candidate === undefined || active.capabilityFingerprint === null || candidate.capabilityFingerprint === null)
        throw new EvolutionInputUnavailable();
      const identity = (profile: typeof active) => ({
        profileId: profile.profileId,
        generation: profile.generation,
        capabilityFingerprint: profile.capabilityFingerprint!,
        credentialFingerprint: profile.credentialFingerprint,
        destinationFingerprint: modelDestinationFingerprint(profile.destination),
      });
      const baselineProfile = identity(active);
      const candidateProfile = identity(candidate);
      const grant = (profile: typeof active, purpose: string) =>
        exactEligibleDataUseGrant(
          this.dataLifecycle.checkEligibility({
            useKind: 'MODEL_PROCESSING',
            userId: this.userId,
            scope: exactDataUseScope({
              processingLocation: 'REMOTE',
              provider: profile.profileId,
              profileGeneration: profile.generation,
              modelRole: 'LLM',
              modelPurpose: purpose,
              destinationFingerprint: modelDestinationFingerprint(profile.destination),
            }),
          }),
        );
      const purposes = (['COGNITION_INTERPRETATION', 'COGNITION_CONSOLIDATION', 'EVIDENCE_ANSWER'] as const).filter(
        (purpose) => (purpose !== 'EVIDENCE_ANSWER' || !this.context.listOnlyByUserChoice()) && grant(active, purpose) !== null,
      );
      const previousRouteId =
        input.intent === 'RENEW_ACTIVE'
          ? this.repository.modelRouteActivationBinding(activePolicy!.evaluationId) === null
            ? this.repository.modelRouteAncestorEvaluation(activePolicy!.candidateId)
            : activePolicy!.evaluationId
          : null;
      const previousRoute = previousRouteId === null ? null : this.repository.modelRouteActivationBinding(previousRouteId);
      if (
        input.intent === 'RENEW_ACTIVE' &&
        (previousRoute === null ||
          previousRoute.candidateProfile.profileId !== profileId ||
          previousRoute.candidateProfile.generation !== candidate.generation ||
          previousRoute.purposes.join('\0') !== purposes.join('\0'))
      )
        throw new EvolutionCommandConflict();
      const evaluationGrants = [grant(active, 'EVOLUTION_EVALUATION'), grant(candidate, 'EVOLUTION_EVALUATION')];
      if (purposes.length === 0 || evaluationGrants.some((item) => item === null) || purposes.some((purpose) => grant(candidate, purpose) === null))
        throw new EvolutionInputUnavailable();
      const dependencies = new Map<string, EvolutionDependency>();
      const add = (dependency: EvolutionDependency) => dependencies.set(JSON.stringify(dependency), dependency);
      add({ owner: 'UC', refKind: 'MODEL_PROFILE', refId: candidate.profileId, refGeneration: String(candidate.generation) });
      for (const item of evaluationGrants) add({ owner: 'DL', refKind: 'GRANT', refId: item!.permissionId, refGeneration: String(item!.generation) });
      for (const purpose of purposes) {
        const item = grant(candidate, purpose)!;
        add({ owner: 'DL', refKind: 'GRANT', refId: item.permissionId, refGeneration: String(item.generation) });
      }
      const startedAtMs =
        input.intent === 'RENEW_ACTIVE'
          ? this.repository.activeContextObservationStartedAt(activePolicy!.evaluationId)
          : input.intent === 'REQUALIFY_SUSPENDED'
            ? policy.updatedAtMs
            : null;
      if (input.intent === 'RENEW_ACTIVE' && startedAtMs === null) throw new EvolutionInputUnavailable();
      const evidence = this.modelRouteEvidenceCut({
        programmeId: programme.programmeId,
        nowMs,
        baselineProfile,
        purposes,
        intent: input.intent,
        startedAtMs,
        priorUnitIds: input.intent === 'NEW_CANDIDATE' ? new Set() : new Set(this.repository.modelRoutePriorUnitIds(programme.programmeId)),
      });
      for (const dependency of evidence.dependencies) add(dependency);
      const { units, trainingDependencies, trainingValidUntilMs } = evidence;
      let validUntilMs = evidence.validUntilMs;
      if (input.intent !== 'NEW_CANDIDATE') {
        const asset = this.repository.modelRouteAsset(input.candidateId);
        if (asset === null || asset.validUntilMs <= nowMs) throw new EvolutionInputUnavailable();
        for (const dependency of asset.dependencies) add(dependency);
        validUntilMs = Math.min(validUntilMs, asset.validUntilMs);
      }
      if (units.length > 100 || dependencies.size > 1_000 || validUntilMs <= nowMs) throw new EvolutionInputUnavailable();
      const evaluationId = randomUUID();
      const candidateId = input.intent === 'NEW_CANDIDATE' ? randomUUID() : input.candidateId;
      this.repository.freezeModelRouteEvaluation({
        evaluationId,
        candidateId,
        intent: input.intent,
        programmeId: programme.programmeId,
        baselineCandidateId: input.intent === 'REQUALIFY_SUSPENDED' ? null : policy.activeCandidateId,
        baselineEvaluationId: input.intent === 'REQUALIFY_SUSPENDED' ? null : policy.activeEvaluationId,
        ...(input.intent === 'REQUALIFY_SUSPENDED' ? { suspendedEvaluationId: policy.activeEvaluationId! } : {}),
        baselinePolicyRevision: policy.revision,
        baselineBundle,
        candidateBundle,
        activationRevision: this.modelRouteUserControl.llmRoleActivation().revision,
        baselineProfile,
        candidateProfile,
        units,
        dependencies: [...dependencies.values()],
        trainingDependencies: [...trainingDependencies.values()],
        trainingValidUntilMs,
        restoreEpoch: this.repository.currentRestoreEpoch(),
        validUntilMs,
        nowMs,
      });
      const result = { evaluationId, state: 'QUEUED' as const, workId: `evaluation:${evaluationId}` };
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

  protected modelRouteEvidenceCut(input: {
    readonly programmeId: string;
    readonly nowMs: number;
    readonly baselineProfile: NonNullable<ReturnType<EvolutionRepository['modelRouteActivationBinding']>>['baselineProfile'];
    readonly purposes: readonly ('COGNITION_INTERPRETATION' | 'COGNITION_CONSOLIDATION' | 'EVIDENCE_ANSWER')[];
    readonly intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED';
    readonly startedAtMs: number | null;
    readonly priorUnitIds: ReadonlySet<string>;
    readonly excludedRunIds?: ReadonlySet<string>;
  }) {
    if (this.cognition === undefined) throw new EvolutionInputUnavailable();
    const usedGroupKeys = new Set<string>();
    const dependencies = new Map<string, EvolutionDependency>();
    const trainingDependencies = new Map<string, EvolutionDependency>();
    const units: Parameters<EvolutionRepository['freezeModelRouteEvaluation']>[0]['units'][number][] = [];
    let validUntilMs = input.nowMs + SIGNAL_RETENTION_MS;
    let trainingValidUntilMs = validUntilMs;
    for (const purpose of input.purposes) {
      const facts =
        purpose === 'EVIDENCE_ANSWER'
          ? this.context.listEvaluationQaFrames(100).flatMap((frame) => {
              if (input.excludedRunIds?.has(frame.runId)) return [];
              const sourceFrame = this.context.samePoolSourceRefs(frame.packId);
              const query = this.context.evaluationInputRef({ kind: 'EXACT_SOURCE', packId: frame.packId });
              const run = this.agentRuntime.findRun(frame.runId);
              if (
                sourceFrame === null ||
                query === null ||
                run === null ||
                sourceFrame.evidenceSources.length === 0 ||
                this.dataLifecycle.agentRunDeletionBarrier(run.runKey) !== null
              )
                return [];
              const queryGrant = exactEligibleDataUseGrant(
                this.dataLifecycle.checkEligibility({
                  useKind: 'EVOLUTION_ANALYSIS',
                  userId: this.userId,
                  scope: exactDataUseScope({ operation: input.programmeId, source: query.sourceId, agent: run.agentRegistrationId }),
                }),
              );
              if (queryGrant === null || !this.sourceEvidence.isSourceRevisionAvailable(query.sourceId, query.sourceRevisionId)) return [];
              const evidence = sourceFrame.evidenceSources.map((source) => {
                const access = exactEligibleDataUseGrant(
                  this.dataLifecycle.checkEligibility({
                    useKind: 'EVOLUTION_ANALYSIS',
                    userId: this.userId,
                    scope: exactDataUseScope({ operation: input.programmeId, source: source.sourceId, agent: run.agentRegistrationId }),
                  }),
                );
                return access === null || !this.sourceEvidence.isSourceRevisionAvailable(source.sourceId, source.sourceRevisionId) ? null : { source, access };
              });
              if (evidence.some((item) => item === null)) return [];
              return [
                {
                  stableId: frame.packId,
                  observedAtMs: frame.createdAtMs,
                  expiresAtMs: frame.expiresAtMs,
                  groupKeys: [`session:${run.agentRegistrationId}:${run.nativeSessionId}`, `source:${query.sourceId}`],
                  operationId: null,
                  packId: frame.packId,
                  runId: frame.runId,
                  dependencies: [
                    { owner: 'CT', refKind: 'PACK', refId: frame.packId, refGeneration: String(frame.expiresAtMs) } as EvolutionDependency,
                    { owner: 'AR', refKind: 'RUN', refId: frame.runId, refGeneration: '1' } as EvolutionDependency,
                    { owner: 'SE', refKind: 'SOURCE', refId: query.sourceId, refGeneration: query.sourceRevisionId } as EvolutionDependency,
                    { owner: 'DL', refKind: 'GRANT', refId: queryGrant.permissionId, refGeneration: String(queryGrant.generation) } as EvolutionDependency,
                    ...evidence.flatMap((item) =>
                      item === null
                        ? []
                        : [
                            { owner: 'SE', refKind: 'SOURCE', refId: item.source.sourceId, refGeneration: item.source.sourceRevisionId } as EvolutionDependency,
                            {
                              owner: 'DL',
                              refKind: 'GRANT',
                              refId: item.access.permissionId,
                              refGeneration: String(item.access.generation),
                            } as EvolutionDependency,
                          ],
                    ),
                  ],
                },
              ];
            })
          : this.cognition.readModelRouteTraces(purpose === 'COGNITION_INTERPRETATION' ? 'INTERPRETATION' : 'CONSOLIDATION', 100).flatMap((trace) => {
              if (
                trace.preparation === null ||
                cognitionRetryProfileDigest(trace.preparation) !==
                  cognitionRetryProfileDigest({
                    profileId: input.baselineProfile.profileId,
                    profileGeneration: input.baselineProfile.generation,
                    destinationFingerprint: input.baselineProfile.destinationFingerprint,
                    capabilityFingerprint: input.baselineProfile.capabilityFingerprint,
                  })
              )
                return [];
              const evidence = this.retryTraceEvidence(trace, input.programmeId);
              return evidence === null
                ? []
                : [
                    {
                      stableId: trace.operationId,
                      observedAtMs: trace.terminalAtMs,
                      expiresAtMs: trace.terminalAtMs + SIGNAL_RETENTION_MS,
                      groupKeys: evidence.groupKeys,
                      operationId: trace.operationId,
                      packId: null,
                      runId: null,
                      dependencies: evidence.dependencies,
                    },
                  ];
            });
      const distinct = facts
        .filter(
          (fact) =>
            fact.groupKeys.every((key) => !usedGroupKeys.has(key)) &&
            (input.startedAtMs === null || fact.observedAtMs >= input.startedAtMs) &&
            !input.priorUnitIds.has(
              createHash('sha256')
                .update(JSON.stringify([purpose, fact.stableId]))
                .digest('hex'),
            ),
        )
        .slice(0, 24);
      const cut = freezeCognitionGroupedCut(distinct, 4);
      if (
        cut === null ||
        (input.intent !== 'RENEW_ACTIVE' && cut.filter((item) => item.split === 'TRAINING').length < 8) ||
        (input.intent === 'RENEW_ACTIVE' ? cut.length < 4 : cut.filter((item) => item.split === 'VERIFICATION').length < 4)
      )
        throw new EvolutionInputUnavailable();
      for (const fact of cut) {
        for (const key of fact.groupKeys) usedGroupKeys.add(key);
        for (const dependency of fact.dependencies) dependencies.set(JSON.stringify(dependency), dependency);
        validUntilMs = Math.min(validUntilMs, fact.expiresAtMs);
        if (input.intent === 'NEW_CANDIDATE' && fact.split === 'TRAINING') {
          for (const dependency of fact.dependencies) trainingDependencies.set(JSON.stringify(dependency), dependency);
          trainingValidUntilMs = Math.min(trainingValidUntilMs, fact.expiresAtMs);
        }
        units.push({
          unitId: createHash('sha256')
            .update(JSON.stringify([purpose, fact.stableId]))
            .digest('hex'),
          groupId: fact.groupId,
          split: input.intent === 'RENEW_ACTIVE' ? 'VERIFICATION' : fact.split,
          purpose,
          operationId: fact.operationId,
          packId: fact.packId,
          runId: fact.runId,
          observedAtMs: fact.observedAtMs,
        });
      }
    }
    if (units.length > 100 || dependencies.size > 1_000 || validUntilMs <= input.nowMs) throw new EvolutionInputUnavailable();
    return { units, dependencies: [...dependencies.values()], trainingDependencies: [...trainingDependencies.values()], trainingValidUntilMs, validUntilMs };
  }

  protected contextFeedbackDependencies(units: readonly FrozenContextEvaluationUnit[], programmeId: string): EvolutionDependency[] | null {
    const dependencies = new Map<string, EvolutionDependency>();
    const add = (dependency: EvolutionDependency) => dependencies.set(JSON.stringify(dependency), dependency);
    for (const unit of units) {
      if (unit.controlledInput !== undefined) {
        const controlled = unit.controlledInput;
        const source = this.sourceEvidence.runFeedback.resolveControlledContextSource({
          userId: this.userId,
          sourceId: controlled.sourceId,
          sourceRevisionId: controlled.sourceRevisionId,
          evidenceSpanId: controlled.evidenceSpanId,
        });
        if (
          source?.agentRegistrationId !== controlled.agentRegistrationId ||
          !this.sourceEvidence.isSourceRevisionAvailable(controlled.commandSourceId, controlled.commandSourceRevisionId)
        )
          return null;
        for (const [sourceId, sourceRevisionId] of [
          [controlled.sourceId, controlled.sourceRevisionId],
          [controlled.commandSourceId, controlled.commandSourceRevisionId],
        ] as const) {
          const access = this.dataLifecycle.checkEligibility({
            useKind: 'EVOLUTION_ANALYSIS',
            userId: this.userId,
            scope: exactDataUseScope({ operation: programmeId, source: sourceId, agent: controlled.agentRegistrationId }),
          });
          if (!access.eligible || access.matchedGrants.length !== 1) return null;
          const grant = access.matchedGrants[0]!;
          add({ owner: 'SE', refKind: 'SOURCE', refId: sourceId, refGeneration: sourceRevisionId });
          add({ owner: 'DL', refKind: 'GRANT', refId: grant.permissionId, refGeneration: String(grant.generation) });
        }
      }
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

  protected modelRouteRenewalEvidence(
    programme: EvolutionProgramme,
    active: NonNullable<ReturnType<EvolutionRepository['activeContextPolicy']>>,
    nowMs: number,
    excludedRunIds: ReadonlySet<string>,
  ) {
    const control = this.modelRouteUserControl;
    const routeId =
      this.repository.modelRouteActivationBinding(active.evaluationId) === null
        ? this.repository.modelRouteAncestorEvaluation(active.candidateId)
        : active.evaluationId;
    const binding = routeId === null ? null : this.repository.modelRouteActivationBinding(routeId);
    const asset = this.repository.modelRouteAsset(active.candidateId);
    const profile = control?.listCognitionModelProfiles().find((item) => item.profileId === active.bundle.llm.profileRef && item.state === 'active');
    const activation = control?.llmRoleActivation();
    if (
      binding === null ||
      asset === null ||
      profile === undefined ||
      activation?.origin !== 'EVOLUTION' ||
      activation.revision < 1 ||
      profile.generation !== binding.candidateProfile.generation ||
      profile.capabilityFingerprint !== binding.candidateProfile.capabilityFingerprint ||
      profile.credentialFingerprint !== binding.candidateProfile.credentialFingerprint ||
      modelDestinationFingerprint(profile.destination) !== binding.candidateProfile.destinationFingerprint ||
      asset.validUntilMs <= nowMs ||
      !this.validEvaluationDependencies(routeId!)
    )
      return null;
    const grant = (purpose: string) =>
      exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'MODEL_PROCESSING',
          userId: this.userId,
          scope: exactDataUseScope({
            processingLocation: 'REMOTE',
            provider: profile.profileId,
            profileGeneration: profile.generation,
            modelRole: 'LLM',
            modelPurpose: purpose,
            destinationFingerprint: modelDestinationFingerprint(profile.destination),
          }),
        }),
      );
    const purposes = (['COGNITION_INTERPRETATION', 'COGNITION_CONSOLIDATION', 'EVIDENCE_ANSWER'] as const).filter(
      (purpose) => (purpose !== 'EVIDENCE_ANSWER' || !this.context.listOnlyByUserChoice()) && grant(purpose) !== null,
    );
    if (purposes.join('\0') !== binding.purposes.join('\0') || grant('EVOLUTION_EVALUATION') === null) return null;
    let evidence: ReturnType<EvolutionRouteDiscovery['modelRouteEvidenceCut']>;
    try {
      evidence = this.modelRouteEvidenceCut({
        programmeId: programme.programmeId,
        nowMs,
        baselineProfile: binding.candidateProfile,
        purposes,
        intent: 'RENEW_ACTIVE',
        startedAtMs: this.repository.activeContextObservationStartedAt(active.evaluationId),
        priorUnitIds: new Set(this.repository.modelRoutePriorUnitIds(programme.programmeId)),
        excludedRunIds,
      });
    } catch (error) {
      if (error instanceof EvolutionInputUnavailable) return null;
      throw error;
    }
    const evaluationGrant = grant('EVOLUTION_EVALUATION')!;
    return {
      activationRevision: activation.revision,
      profile: binding.candidateProfile,
      purposes,
      units: evidence.units,
      validUntilMs: Math.min(evidence.validUntilMs, asset.validUntilMs),
      dependencies: [
        ...evidence.dependencies,
        ...asset.dependencies,
        { owner: 'UC', refKind: 'MODEL_PROFILE', refId: profile.profileId, refGeneration: String(profile.generation) } as EvolutionDependency,
        { owner: 'DL', refKind: 'GRANT', refId: evaluationGrant.permissionId, refGeneration: String(evaluationGrant.generation) } as EvolutionDependency,
        ...purposes.map((purpose): EvolutionDependency => {
          const item = grant(purpose)!;
          return { owner: 'DL', refKind: 'GRANT', refId: item.permissionId, refGeneration: String(item.generation) };
        }),
      ],
    };
  }

  protected modelRouteRequalificationEvidence(
    programme: EvolutionProgramme,
    candidateId: string,
    profileId: string,
    suspendedAtMs: number,
    nowMs: number,
    excludedRunIds: ReadonlySet<string>,
  ) {
    const control = this.modelRouteUserControl;
    const asset = this.repository.modelRouteAsset(candidateId);
    const ancestorId = this.repository.modelRouteAncestorEvaluation(candidateId);
    const approved = ancestorId === null ? null : this.repository.modelRouteActivationBinding(ancestorId);
    const profiles = control?.listCognitionModelProfiles();
    const baseline = profiles?.find((profile) => profile.role === 'LLM' && profile.state === 'active');
    const candidate = profiles?.find((profile) => profile.profileId === profileId && profile.role === 'LLM' && profile.state === 'verified');
    const activation = control?.llmRoleActivation();
    if (
      asset === null ||
      asset.validUntilMs <= nowMs ||
      approved === null ||
      baseline === undefined ||
      candidate === undefined ||
      activation?.origin !== 'MANUAL' ||
      baseline.capabilityFingerprint === null ||
      candidate.capabilityFingerprint === null ||
      candidate.generation !== asset.profile.generation ||
      candidate.capabilityFingerprint !== asset.profile.capabilityFingerprint ||
      candidate.credentialFingerprint !== asset.profile.credentialFingerprint ||
      modelDestinationFingerprint(candidate.destination) !== asset.profile.destinationFingerprint
    )
      return null;
    const identity = (profile: typeof baseline) => ({
      profileId: profile.profileId,
      generation: profile.generation,
      capabilityFingerprint: profile.capabilityFingerprint!,
      credentialFingerprint: profile.credentialFingerprint,
      destinationFingerprint: modelDestinationFingerprint(profile.destination),
    });
    const baselineProfile = identity(baseline);
    const candidateProfile = identity(candidate);
    const grant = (profile: typeof baseline, purpose: string) =>
      exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'MODEL_PROCESSING',
          userId: this.userId,
          scope: exactDataUseScope({
            processingLocation: 'REMOTE',
            provider: profile.profileId,
            profileGeneration: profile.generation,
            modelRole: 'LLM',
            modelPurpose: purpose,
            destinationFingerprint: modelDestinationFingerprint(profile.destination),
          }),
        }),
      );
    const purposes = (['COGNITION_INTERPRETATION', 'COGNITION_CONSOLIDATION', 'EVIDENCE_ANSWER'] as const).filter(
      (purpose) => (purpose !== 'EVIDENCE_ANSWER' || !this.context.listOnlyByUserChoice()) && grant(baseline, purpose) !== null,
    );
    if (
      purposes.length === 0 ||
      purposes.join('\0') !== approved.purposes.join('\0') ||
      grant(baseline, 'EVOLUTION_EVALUATION') === null ||
      grant(candidate, 'EVOLUTION_EVALUATION') === null ||
      purposes.some((purpose) => grant(candidate, purpose) === null)
    )
      return null;
    let evidence: ReturnType<EvolutionRouteDiscovery['modelRouteEvidenceCut']>;
    try {
      evidence = this.modelRouteEvidenceCut({
        programmeId: programme.programmeId,
        nowMs,
        baselineProfile,
        purposes,
        intent: 'REQUALIFY_SUSPENDED',
        startedAtMs: suspendedAtMs,
        priorUnitIds: new Set(this.repository.modelRoutePriorUnitIds(programme.programmeId)),
        excludedRunIds,
      });
    } catch (error) {
      if (error instanceof EvolutionInputUnavailable) return null;
      throw error;
    }
    const dependencies = new Map<string, EvolutionDependency>();
    for (const dependency of [
      ...asset.dependencies,
      ...evidence.dependencies,
      { owner: 'UC', refKind: 'MODEL_PROFILE', refId: candidate.profileId, refGeneration: String(candidate.generation) } as EvolutionDependency,
    ])
      dependencies.set(JSON.stringify(dependency), dependency);
    for (const profile of [baseline, candidate]) {
      for (const purpose of ['EVOLUTION_EVALUATION', ...purposes]) {
        const item = grant(profile, purpose)!;
        const dependency: EvolutionDependency = { owner: 'DL', refKind: 'GRANT', refId: item.permissionId, refGeneration: String(item.generation) };
        dependencies.set(JSON.stringify(dependency), dependency);
      }
    }
    return {
      route: { activationRevision: activation.revision, baselineProfile, profile: candidateProfile, purposes, units: evidence.units },
      dependencies: [...dependencies.values()],
      validUntilMs: Math.min(asset.validUntilMs, evidence.validUntilMs),
    };
  }

  protected contextAssetSupport(
    programmeId: string,
    candidateId: string,
  ): {
    readonly dependencies: readonly EvolutionDependency[];
    readonly expiresAtMs: number;
    readonly remote: boolean;
  } | null {
    const trainingEvaluationId = this.repository.candidateTrainingEvaluationId(candidateId);
    if (trainingEvaluationId === null) return null;
    const candidate = this.repository.contextCandidatePolicy(candidateId);
    if (candidate === null) return null;
    const trainingSummary = this.repository.evaluationSummary(this.userId, trainingEvaluationId);
    if (trainingSummary?.baselineBudgetPercent !== 100 && trainingSummary?.baselineBudgetPercent !== 75) return null;
    const trainingIdentity = this.repository.activationCandidate(this.userId, trainingEvaluationId);
    if (trainingIdentity === null) return null;
    const routeId = this.repository.modelRouteAncestorEvaluation(trainingIdentity.candidateId);
    const route = routeId === null ? null : this.repository.modelRouteActivationBinding(routeId);
    if (!this.candidateQaReady(trainingEvaluationId, trainingIdentity.payloadDigest, 'TRAINING', route?.candidateProfile)) return null;
    const training = this.repository.trainingContextUnits(trainingEvaluationId);
    if (training.length < 8) return null;
    const trainingDependencies = this.contextFeedbackDependencies(training, programmeId);
    if (trainingDependencies === null) return null;
    const dependencies = new Map<string, EvolutionDependency>();
    const add = (dependency: EvolutionDependency) => dependencies.set(JSON.stringify(dependency), dependency);
    for (const dependency of trainingDependencies) add(dependency);
    let expiresAtMs = Number.MAX_SAFE_INTEGER;
    for (const unit of training) {
      const input = this.contextUnitInput(unit, programmeId);
      if (input.state !== 'READY') return null;
      if (!candidate.remote) {
        if (candidate.context.weightMode !== 'EQUAL' || candidate.context.route !== 'CURRENT' || candidate.context.optionalBudgetPercent === 100) return null;
        const compared = this.compareContextUnit(unit, programmeId, trainingSummary.baselineBudgetPercent, candidate.context.optionalBudgetPercent);
        if (compared.state !== 'READY') return null;
      }
      expiresAtMs = Math.min(expiresAtMs, input.expiresAtMs);
      if (input.inputRef.kind !== 'EXACT_SOURCE') return null;
      add({ owner: 'CT', refKind: 'PACK', refId: input.inputRef.packId, refGeneration: String(input.expiresAtMs) });
      for (const source of input.evidenceSources) {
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
    return { dependencies: [...dependencies.values()], expiresAtMs, remote: candidate.remote };
  }
}
