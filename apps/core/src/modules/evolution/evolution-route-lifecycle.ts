import { createHash, randomUUID } from 'node:crypto';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { BASELINE_BEHAVIOR_BUNDLE, BehaviorPolicyBundleSchema, behaviorPolicyDigest, changesOnlyTarget } from './behavior-policy.js';
import { EvolutionCommandConflict, ModelRouteBusy } from './evolution-comparison.js';
import { EvolutionWork } from './evolution-work.js';
import { EvolutionModelWork } from './evolution-model-work.js';

export class EvolutionRouteLifecycle extends EvolutionWork {
  override createModelRouteEvaluation(input: Parameters<EvolutionWork['createModelRouteEvaluation']>[0]) {
    if (input.intent !== 'REQUALIFY_SUSPENDED') return super.createModelRouteEvaluation(input);
    const bundle = this.repository.candidateBundle(input.candidateId);
    if (
      bundle === null ||
      (JSON.stringify(bundle.context) === JSON.stringify(BASELINE_BEHAVIOR_BUNDLE.context) &&
        bundle.cognition.guidanceText === '' &&
        bundle.cognition.maxRetryRounds === null &&
        bundle.nudge.mode === 'NORMAL')
    )
      return super.createModelRouteEvaluation(input);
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
        !programme.enabled ||
        programme.commandGeneration !== input.expectedCommandGeneration ||
        this.repository.openOfflineEvaluation(programme.programmeId) !== null
      )
        throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(programme.programmeId);
      if (
        policy.state !== 'SUSPENDED' ||
        policy.revision !== input.expectedBaselineRevision ||
        policy.activeCandidateId !== input.candidateId ||
        policy.activeEvaluationId === null
      )
        throw new EvolutionCommandConflict();
      const nowMs = Date.now();
      const evaluationId = this.freezeSuspendedBundleRequalification(programme, policy, nowMs);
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

  override configure(input: Parameters<EvolutionWork['configure']>[0]): number {
    if (input.enabled) return super.configure(input);
    return this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      if (programme !== null) {
        const policy = this.repository.policyState(programme.programmeId);
        const activation = this.modelRouteUserControl?.llmRoleActivation();
        const active = this.modelRouteUserControl?.listCognitionModelProfiles().find((profile) => profile.role === 'LLM' && profile.state === 'active');
        if (
          (policy.activeAuthorizationId ?? policy.activeApprovalId) !== null &&
          activation?.origin === 'EVOLUTION' &&
          activation.activationId === (policy.activeAuthorizationId ?? policy.activeApprovalId) &&
          active !== undefined
        )
          this.restoreCurrentModelRoute(policy, active.profileId, false, true);
      }
      return super.configure(input);
    });
  }

  private modelCredentialAvailable(profile: { readonly credentialRef: string | null }): boolean {
    if (profile.credentialRef === null) return true;
    try {
      return this.modelCredentialPresent?.(profile.credentialRef) ?? false;
    } catch {
      return false;
    }
  }

  override scanFeedback(nowMs: number, freezeEvaluation = true) {
    const result = super.scanFeedback(nowMs, freezeEvaluation);
    this.reconcileInvalidModelRoute('MODEL_ROUTE_INVALIDATED');
    return result;
  }

  override async executeClaim(claim: Parameters<EvolutionWork['executeClaim']>[0], signal: AbortSignal): Promise<void> {
    await super.executeClaim(claim, signal);
    this.reconcileInvalidModelRoute('MODEL_ROUTE_INVALIDATED');
  }

  override invalidateSource(sourceId: string): void {
    super.invalidateSource(sourceId);
    this.reconcileInvalidModelRoute('SOURCE_DELETED');
  }

  override invalidatePackRetention(): void {
    super.invalidatePackRetention();
    this.reconcileInvalidModelRoute('PACK_EXPIRED');
  }

  override invalidateCognitionWithdrawal(cognitionId: string): void {
    super.invalidateCognitionWithdrawal(cognitionId);
    this.reconcileInvalidModelRoute('COGNITION_WITHDRAWN');
  }

  override invalidateForContextConfiguration(): void {
    super.invalidateForContextConfiguration();
    this.reconcileInvalidModelRoute('CONTEXT_CONFIGURATION_CHANGED');
  }

  override invalidateForQaAvailability(): void {
    super.invalidateForQaAvailability();
    this.reconcileInvalidModelRoute('QA_POLICY_CHANGED');
  }

  override invalidateForFeedbackChange(sourceId: string, runIds: readonly string[]): void {
    super.invalidateForFeedbackChange(sourceId, runIds);
    this.reconcileInvalidModelRoute('FEEDBACK_REVISED');
  }

  override invalidateRun(runId: string): void {
    super.invalidateRun(runId);
    this.reconcileInvalidModelRoute('RUN_DELETED');
  }

  override invalidateGrant(permissionId: string): void {
    super.invalidateGrant(permissionId);
    this.reconcileInvalidModelRoute('MODEL_GRANT_REVOKED');
  }

  override invalidateModelProfile(profileId: string): void {
    super.invalidateModelProfile(profileId);
    this.reconcileInvalidModelRoute('MODEL_PROFILE_CHANGED');
  }

  protected override rollbackAfterRegression(programmeId: string, evaluationId: string, reasonCode: string): void {
    const policy = this.repository.policyState(programmeId);
    if (policy.activeEvaluationId === evaluationId && this.modelRouteUserControl?.llmRoleActivation().origin === 'EVOLUTION') {
      this.reconcileInvalidModelRoute(reasonCode, true);
      return;
    }
    super.rollbackAfterRegression(programmeId, evaluationId, reasonCode);
  }

  private reconcileInvalidModelRoute(reasonCode: string, force = false): void {
    this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      if (programme === null) return;
      const policy = this.repository.policyState(programme.programmeId);
      const activation = this.modelRouteUserControl?.llmRoleActivation();
      if (
        !['ACTIVE', 'SUSPENDED'].includes(policy.state) ||
        policy.activeCandidateId === null ||
        policy.activeEvaluationId === null ||
        activation?.origin !== 'EVOLUTION' ||
        activation.activationId !== (policy.activeAuthorizationId ?? policy.activeApprovalId)
      )
        return;
      const bundle = this.repository.candidateBundle(policy.activeCandidateId);
      const active = this.modelRouteUserControl?.listCognitionModelProfiles().find((profile) => profile.role === 'LLM' && profile.state === 'active');
      if (bundle?.llm.profileRef === null || bundle === null || active?.profileId !== bundle.llm.profileRef) return;
      if (!force && this.eligibleActiveLlm(active.profileId, active.generation)) return;
      const restored = this.restoreCurrentModelRoute(policy, active.profileId, false);
      const previous = restored.forceBaseline ? null : this.validPreviousPolicy(policy);
      if (this.repository.activationCandidate(this.userId, policy.activeEvaluationId) !== null)
        this.repository.invalidateContextEvaluation(policy.activeEvaluationId, reasonCode, Date.now());
      this.repository.rollbackContextPolicy({
        programmeId: programme.programmeId,
        expectedEvaluationId: policy.activeEvaluationId,
        previous,
        ...(restored.modelRoute === undefined ? {} : { modelRoute: restored.modelRoute }),
        reasonCode,
        nowMs: Date.now(),
      });
    });
  }

  approvedRetiredModelProfile(profileId: string, generation: number, credentialFingerprint: string | null): boolean {
    const programme = this.repository.findProgramme(this.userId);
    if (programme === null || !programme.enabled) return false;
    const policy = this.repository.policyState(programme.programmeId);
    if (policy.state !== 'SUSPENDED' || policy.activeCandidateId === null || (policy.activeAuthorizationId ?? policy.activeApprovalId) === null) return false;
    const bundle = this.repository.candidateBundle(policy.activeCandidateId);
    const asset = this.repository.modelRouteAsset(policy.activeCandidateId);
    const profile = this.modelRouteUserControl?.listCognitionModelProfiles().find((entry) => entry.profileId === profileId);
    return (
      bundle?.llm.profileRef === profileId &&
      asset?.profile.profileId === profileId &&
      asset.profile.generation === generation &&
      asset.profile.credentialFingerprint === credentialFingerprint &&
      profile?.role === 'LLM' &&
      profile.state === 'retired' &&
      profile.generation === generation &&
      profile.credentialFingerprint === credentialFingerprint &&
      profile.capabilityFingerprint === asset.profile.capabilityFingerprint &&
      modelDestinationFingerprint(profile.destination) === asset.profile.destinationFingerprint
    );
  }

  eligibleActiveLlm(profileId: string, generation: number): boolean {
    const selected = this.modelRouteUserControl?.listCognitionModelProfiles().find((profile) => profile.role === 'LLM' && profile.state === 'active');
    if (selected === undefined || selected.profileId !== profileId || selected.generation !== generation || !this.modelCredentialAvailable(selected))
      return false;
    const activation = this.modelRouteUserControl?.llmRoleActivation();
    if (activation === undefined || activation.origin === 'MANUAL') return true;
    const programme = this.repository.findProgramme(this.userId);
    if (programme === null) return false;
    const policy = this.repository.policyState(programme.programmeId);
    if (
      policy.state !== 'ACTIVE' ||
      (policy.activeAuthorizationId ?? policy.activeApprovalId) !== activation.activationId ||
      policy.activeCandidateId === null ||
      policy.activeEvaluationId === null
    )
      return false;
    const active = this.repository.activeBehaviorPolicy(this.userId, Date.now());
    if (active === null || active.bundle.llm.profileRef !== profileId) return false;
    const routeId =
      this.repository.modelRouteActivationBinding(policy.activeEvaluationId) === null
        ? this.repository.modelRouteAncestorEvaluation(policy.activeCandidateId)
        : policy.activeEvaluationId;
    const route = routeId === null ? null : this.repository.modelRouteActivationBinding(routeId);
    return (
      route !== null &&
      route.candidateProfile.profileId === profileId &&
      route.candidateProfile.generation === generation &&
      this.validEvaluationDependencies(routeId!) &&
      this.validEvaluationDependencies(policy.activeEvaluationId) &&
      this.contextPolicyQaStatus(policy.activeEvaluationId, active.bundle) === 'QUALIFIED'
    );
  }

  modelWork(): EvolutionModelWork {
    return new EvolutionModelWork(
      this.repository,
      this.sourceEvidence,
      this.agentRuntime,
      this.context,
      this.dataLifecycle,
      this.userId,
      this.approvals,
      this.configurationCatalog,
      this.decisionSupportEnvelope,
      this.judgmentStandards,
      this.cognition,
      this.guidanceModelResolver,
      this.currentCognitionModelIdentity,
      this.modelRouteUserControl,
      this.modelCredentialPresent,
    );
  }

  rollbackContext(input: { readonly commandId: string; readonly expectedPolicyRevision: number }): {
    readonly state: 'PREVIOUS' | 'BASELINE';
    readonly policyRevision: number;
    readonly reasonCode: string;
  } {
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      if (programme === null) throw new EvolutionCommandConflict();
      const safetyReplay = this.repository.rollbackSafetyReceipt(programme.programmeId, input.commandId);
      if (safetyReplay !== null) {
        if (safetyReplay.fingerprint !== fingerprint) throw new EvolutionCommandConflict();
        return JSON.parse(safetyReplay.resultJson) as { state: 'PREVIOUS' | 'BASELINE'; policyRevision: number; reasonCode: string };
      }
      if (!programme.enabled || this.repository.commandReceipt(input.commandId) !== null) throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(programme.programmeId);
      if (!['ACTIVE', 'SUSPENDED'].includes(policy.state) || policy.activeEvaluationId === null || policy.revision !== input.expectedPolicyRevision)
        throw new EvolutionCommandConflict();
      const activeBundle =
        (policy.state === 'ACTIVE'
          ? this.repository.activeBehaviorPolicy(this.userId, Date.now())?.bundle
          : policy.activeCandidateId === null
            ? null
            : this.repository.candidateBundle(policy.activeCandidateId)) ?? undefined;
      const routeRestore =
        activeBundle?.llm.profileRef === null || activeBundle === undefined ? null : this.restoreCurrentModelRoute(policy, activeBundle.llm.profileRef, true);
      const previous = routeRestore?.forceBaseline ? null : this.validPreviousPolicy(policy);
      const reasonCode = policy.previousEvaluationId !== null && previous === null ? 'USER_ROLLBACK:PREVIOUS_POLICY_UNAVAILABLE' : 'USER_ROLLBACK';
      const nowMs = Date.now();
      this.repository.invalidateContextEvaluation(policy.activeEvaluationId, 'USER_ROLLBACK', nowMs);
      const shadow = this.repository.currentShadow(programme.programmeId);
      if (shadow !== null)
        this.repository.cancelShadow({
          programmeId: programme.programmeId,
          shadowId: shadow.shadowId,
          reasonCode: 'BASELINE_CHANGED',
          nowMs,
        });
      const state = this.repository.rollbackContextPolicy({
        programmeId: programme.programmeId,
        expectedEvaluationId: policy.activeEvaluationId,
        previous,
        ...(routeRestore?.modelRoute === undefined ? {} : { modelRoute: routeRestore.modelRoute }),
        reasonCode,
        nowMs,
      });
      if (state === 'STALE') throw new EvolutionCommandConflict();
      const result = { state, policyRevision: policy.revision + 1, reasonCode };
      this.repository.recordRollbackSafetyReceipt({
        programmeId: programme.programmeId,
        policyRevision: result.policyRevision,
        commandId: input.commandId,
        fingerprint,
        resultJson: JSON.stringify(result),
      });
      return result;
    });
  }

  private restoreCurrentModelRoute(
    policy: ReturnType<typeof this.repository.policyState>,
    profileId: string,
    enforceBusy: boolean,
    toManualBase = false,
  ): {
    readonly forceBaseline: boolean;
    readonly modelRoute?: { readonly profileId: string; readonly generation: number; readonly activationRevision: number };
  } {
    const control = this.modelRouteUserControl;
    const activation = control?.llmRoleActivation();
    const profiles = control?.listCognitionModelProfiles() ?? [];
    const active = profiles.find((profile) => profile.role === 'LLM' && profile.state === 'active');
    if (
      control === undefined ||
      activation?.origin !== 'EVOLUTION' ||
      activation.activationId !== (policy.activeAuthorizationId ?? policy.activeApprovalId) ||
      active?.profileId !== profileId
    )
      throw new EvolutionCommandConflict();
    const candidatePrevious = policy.previousEvaluationId === null ? null : this.repository.activationCandidate(this.userId, policy.previousEvaluationId);
    const candidatePreviousBundle = candidatePrevious === null ? null : BehaviorPolicyBundleSchema.parse(JSON.parse(candidatePrevious.bundleJson));
    const prior =
      toManualBase || (candidatePreviousBundle?.llm.profileRef === active.profileId && this.validPreviousPolicy(policy) === null) ? null : candidatePrevious;
    const priorBundle = prior === null ? null : BehaviorPolicyBundleSchema.parse(JSON.parse(prior.bundleJson));
    const priorProfileId = priorBundle?.llm.profileRef ?? activation.manualBaseProfileId;
    const priorRouteId =
      prior !== null && priorBundle?.llm.profileRef !== null
        ? this.repository.modelRouteActivationBinding(policy.previousEvaluationId!) === null
          ? this.repository.modelRouteAncestorEvaluation(prior.candidateId)
          : policy.previousEvaluationId
        : null;
    const priorRoute = priorRouteId === null ? null : this.repository.modelRouteActivationBinding(priorRouteId);
    const targetGeneration = priorRoute?.candidateProfile.generation ?? activation.manualBaseGeneration;
    const target = priorProfileId === null ? null : profiles.find((profile) => profile.profileId === priorProfileId);
    const purposeRouteId =
      policy.activeCandidateId === null
        ? null
        : this.repository.modelRouteActivationBinding(policy.activeEvaluationId!) === null
          ? this.repository.modelRouteAncestorEvaluation(policy.activeCandidateId)
          : policy.activeEvaluationId;
    const currentRoute = purposeRouteId === null ? null : this.repository.modelRouteActivationBinding(purposeRouteId);
    const purposes = currentRoute?.purposes ?? ['COGNITION_INTERPRETATION'];
    const eligible =
      target !== null &&
      target !== undefined &&
      target.role === 'LLM' &&
      target.generation === targetGeneration &&
      target.capabilityFingerprint !== null &&
      this.modelCredentialAvailable(target) &&
      (target.state === 'retired' || target.state === 'verified' || target.state === 'active') &&
      purposes.every(
        (purpose) =>
          exactEligibleDataUseGrant(
            this.dataLifecycle.checkEligibility({
              useKind: 'MODEL_PROCESSING',
              userId: this.userId,
              scope: exactDataUseScope({
                processingLocation: 'REMOTE',
                provider: target.profileId,
                profileGeneration: target.generation,
                modelRole: 'LLM',
                modelPurpose: purpose,
                destinationFingerprint: modelDestinationFingerprint(target.destination),
              }),
            }),
          ) !== null,
      );
    const restoreId = eligible ? target!.profileId : null;
    const previousActivationId = policy.previousAuthorizationId ?? policy.previousApprovalId;
    if (enforceBusy && restoreId !== active.profileId) {
      const busy = this.repository.modelRouteBusy(active.profileId);
      if (busy.length > 0) throw new ModelRouteBusy(busy);
    }
    if (restoreId === active.profileId && prior !== null && previousActivationId !== null) {
      control.rebindEvaluatedLlm({
        profileId: active.profileId,
        expectedGeneration: active.generation,
        expectedRevision: activation.revision,
        previousApprovalId: activation.activationId!,
        approvalId: previousActivationId,
      });
      return { forceBaseline: false, modelRoute: { profileId: active.profileId, generation: active.generation, activationRevision: activation.revision + 1 } };
    }
    const nextOrigin = restoreId !== null && priorRoute !== null && previousActivationId !== null ? 'EVOLUTION' : 'MANUAL';
    control.restoreApprovedModelProfile({
      currentProfileId: active.profileId,
      currentGeneration: active.generation,
      expectedRevision: activation.revision,
      previousApprovalId: activation.activationId!,
      targetProfileId: restoreId,
      targetGeneration: restoreId === null ? null : target!.generation,
      nextOrigin,
      nextApprovalId: nextOrigin === 'EVOLUTION' ? previousActivationId : null,
    });
    return {
      forceBaseline: restoreId === null || (prior === null && nextOrigin === 'MANUAL'),
      ...(nextOrigin === 'EVOLUTION' && target !== null && target !== undefined
        ? { modelRoute: { profileId: target.profileId, generation: target.generation, activationRevision: activation.revision + 1 } }
        : {}),
    };
  }

  activateContext(input: {
    readonly commandId: string;
    readonly evaluationId: string;
    readonly expectedProgrammeRevision: number;
    readonly expectedEvaluationRevision: number;
    readonly expectedPolicyRevision: number;
  }): { readonly candidateId: string; readonly approvalId: string; readonly policyRevision: number } {
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.repository.transact(() => {
      const receipt = this.repository.commandReceipt(input.commandId);
      if (receipt !== null) {
        if (receipt.kind !== 'ACTIVATE' || receipt.fingerprint !== fingerprint || receipt.resultRef === null) {
          throw new EvolutionCommandConflict();
        }
        return JSON.parse(receipt.resultRef) as { candidateId: string; approvalId: string; policyRevision: number };
      }
      const nowMs = Date.now();
      const candidate = this.repository.activationCandidate(this.userId, input.evaluationId);
      if (
        candidate === null ||
        candidate.programmeRevision !== input.expectedProgrammeRevision ||
        candidate.evaluationRevision !== input.expectedEvaluationRevision ||
        candidate.restoreEpoch !== this.repository.currentRestoreEpoch() ||
        candidate.validUntilMs <= nowMs
      ) {
        throw new EvolutionCommandConflict();
      }
      const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(candidate.bundleJson));
      if (behaviorPolicyDigest(bundle) !== candidate.payloadDigest) throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(candidate.programmeId);
      if (
        policy.revision !== input.expectedPolicyRevision ||
        policy.revision !== candidate.baselinePolicyRevision ||
        policy.activeEvaluationId === input.evaluationId
      )
        throw new EvolutionCommandConflict();
      if (candidate.intent === 'REQUALIFY_SUSPENDED') {
        if (
          policy.state !== 'SUSPENDED' ||
          policy.activeCandidateId !== candidate.candidateId ||
          policy.activeEvaluationId !== candidate.suspendedEvaluationId ||
          candidate.baselineCandidateId !== null
        )
          throw new EvolutionCommandConflict();
      } else if (policy.activeCandidateId !== candidate.baselineCandidateId) throw new EvolutionCommandConflict();
      if (candidate.intent === 'NEW_CANDIDATE') {
        const baseline = policy.state === 'ACTIVE' ? this.repository.activeBehaviorPolicy(this.userId, nowMs)?.bundle : BASELINE_BEHAVIOR_BUNDLE;
        if (baseline === undefined || !changesOnlyTarget(baseline, bundle, candidate.target)) throw new EvolutionCommandConflict();
      }
      if (
        candidate.intent === 'RENEW_ACTIVE' &&
        (policy.state !== 'ACTIVE' || policy.activeEvaluationId !== candidate.baselineEvaluationId || policy.activeCandidateId !== candidate.candidateId)
      )
        throw new EvolutionCommandConflict();
      const route =
        (candidate.target === 'SAPILUME_LLM_ROUTE_V1' && candidate.intent !== 'RENEW_ACTIVE') ||
        (candidate.intent === 'REQUALIFY_SUSPENDED' &&
          bundle.llm.profileRef !== null &&
          this.repository.modelRouteActivationBinding(input.evaluationId) !== null)
          ? this.requireActivatableModelRoute(input.evaluationId, bundle)
          : null;
      const inheritedRoute =
        route === null && bundle.llm.profileRef !== null
          ? candidate.target === 'SAPILUME_LLM_ROUTE_V1' && candidate.intent === 'RENEW_ACTIVE'
            ? this.requireRenewableModelRoute(input.evaluationId, bundle.llm.profileRef, policy.activeAuthorizationId ?? policy.activeApprovalId)
            : this.requireInheritedModelRoute(candidate.candidateId, bundle.llm.profileRef, policy.activeAuthorizationId ?? policy.activeApprovalId)
          : null;
      if (this.contextPolicyQaStatus(input.evaluationId, bundle) !== 'QUALIFIED') throw new EvolutionCommandConflict();
      if (!this.validEvaluationDependencies(input.evaluationId)) throw new EvolutionCommandConflict();
      if (route === null && !this.cognitionBindingCurrent(input.evaluationId)) throw new EvolutionCommandConflict();
      if (candidate.target === 'DECISION_SUPPORT_DELIVERY_V1') {
        const units = this.repository.evaluationUnitCounts(input.evaluationId);
        if (!this.decisionSupportEnvelope.withinScope(bundle) || units.training < 3 || units.verification !== 1 || units.unavailableOutput !== 0)
          throw new EvolutionCommandConflict();
      }
      const approvalId = randomUUID();
      const approval = {
        approvalId,
        commandId: input.commandId,
        userId: this.userId,
        candidateId: candidate.candidateId,
        evaluationId: input.evaluationId,
        payloadDigest: candidate.payloadDigest,
        expectedRevisionsJson: JSON.stringify({
          programme: input.expectedProgrammeRevision,
          evaluation: input.expectedEvaluationRevision,
          policy: input.expectedPolicyRevision,
          restoreEpoch: candidate.restoreEpoch,
        }),
        previousRefJson: JSON.stringify({
          candidateId: policy.state === 'ACTIVE' ? policy.activeCandidateId : null,
          evaluationId: policy.state === 'ACTIVE' ? policy.activeEvaluationId : null,
        }),
        approvedAtMs: nowMs,
      };
      this.approvals.record(approval);
      const authorizationId = approvalId;
      this.approvals.authorizeManual(approval, authorizationId);
      if (route !== null)
        this.modelRouteUserControl!.activateEvaluatedLlm({
          profileId: route.candidateProfile.profileId,
          expectedGeneration: route.candidateProfile.generation,
          expectedRevision: route.activationRevision,
          approvalId,
        });
      if (inheritedRoute !== null)
        this.modelRouteUserControl!.rebindEvaluatedLlm({
          profileId: inheritedRoute.profileId,
          expectedGeneration: inheritedRoute.generation,
          expectedRevision: inheritedRoute.activationRevision,
          previousApprovalId: inheritedRoute.previousApprovalId,
          approvalId,
        });
      const shadow = this.repository.currentShadow(candidate.programmeId);
      if (shadow !== null)
        this.repository.cancelShadow({
          programmeId: candidate.programmeId,
          shadowId: shadow.shadowId,
          reasonCode: 'BASELINE_CHANGED',
          nowMs,
        });
      const policyRevision =
        candidate.intent === 'RENEW_ACTIVE'
          ? this.repository.renewContextPolicy({
              programmeId: candidate.programmeId,
              expectedPolicyRevision: input.expectedPolicyRevision,
              candidateId: candidate.candidateId,
              baselineEvaluationId: candidate.baselineEvaluationId!,
              evaluationId: input.evaluationId,
              contextQaEvaluationId: this.repository.contextQaEvaluationId(input.evaluationId),
              ...(route === null && inheritedRoute === null
                ? {}
                : {
                    modelRoute:
                      route === null
                        ? {
                            profileId: inheritedRoute!.profileId,
                            generation: inheritedRoute!.generation,
                            activationRevision: inheritedRoute!.activationRevision + 1,
                          }
                        : {
                            profileId: route.candidateProfile.profileId,
                            generation: route.candidateProfile.generation,
                            activationRevision: route.activationRevision + 1,
                          },
                  }),
              approvalId,
              authorizationId,
              nowMs,
            })
          : this.repository.activateContextPolicy({
              programmeId: candidate.programmeId,
              expectedPolicyRevision: input.expectedPolicyRevision,
              candidateId: candidate.candidateId,
              evaluationId: input.evaluationId,
              contextQaEvaluationId: this.repository.contextQaEvaluationId(input.evaluationId),
              ...(route === null && inheritedRoute === null
                ? {}
                : {
                    modelRoute:
                      route === null
                        ? {
                            profileId: inheritedRoute!.profileId,
                            generation: inheritedRoute!.generation,
                            activationRevision: inheritedRoute!.activationRevision + 1,
                          }
                        : {
                            profileId: route.candidateProfile.profileId,
                            generation: route.candidateProfile.generation,
                            activationRevision: route.activationRevision + 1,
                          },
                  }),
              approvalId,
              authorizationId,
              nowMs,
            });
      const result = { candidateId: candidate.candidateId, approvalId, policyRevision };
      if (candidate.target === 'DECISION_SUPPORT_DELIVERY_V1' && !this.repository.consumeDecisionSupportEvidence(input.evaluationId, authorizationId))
        throw new EvolutionCommandConflict();
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: candidate.programmeId,
        kind: 'ACTIVATE',
        fingerprint,
        resultRef: JSON.stringify(result),
        nowMs,
      });
      return result;
    });
  }

  private requireActivatableModelRoute(evaluationId: string, bundle: ReturnType<typeof BehaviorPolicyBundleSchema.parse>) {
    const binding = this.repository.modelRouteActivationBinding(evaluationId);
    const control = this.modelRouteUserControl;
    if (binding === null || control === undefined || bundle.llm.profileRef !== binding.candidateProfile.profileId) throw new EvolutionCommandConflict();
    const activation = control.llmRoleActivation();
    const profiles = control.listCognitionModelProfiles();
    const baseline = profiles.find((profile) => profile.profileId === binding.baselineProfile.profileId);
    const candidate = profiles.find((profile) => profile.profileId === binding.candidateProfile.profileId);
    const matches = (profile: typeof baseline, expected: typeof binding.baselineProfile) =>
      profile !== undefined &&
      profile.role === 'LLM' &&
      profile.generation === expected.generation &&
      profile.capabilityFingerprint === expected.capabilityFingerprint &&
      profile.credentialFingerprint === expected.credentialFingerprint &&
      modelDestinationFingerprint(profile.destination) === expected.destinationFingerprint;
    if (
      activation.revision !== binding.activationRevision ||
      !matches(baseline, binding.baselineProfile) ||
      !matches(candidate, binding.candidateProfile) ||
      baseline?.state !== 'active' ||
      candidate?.state !== 'verified' ||
      !this.modelCredentialAvailable(baseline) ||
      !this.modelCredentialAvailable(candidate)
    )
      throw new EvolutionCommandConflict();
    const grant = (profile: NonNullable<typeof candidate>, purpose: string) =>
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
    const actualPurposes = (['COGNITION_INTERPRETATION', 'COGNITION_CONSOLIDATION', 'EVIDENCE_ANSWER'] as const).filter(
      (purpose) => (purpose !== 'EVIDENCE_ANSWER' || !this.context.listOnlyByUserChoice()) && grant(baseline!, purpose) !== null,
    );
    if (
      actualPurposes.join('\0') !== binding.purposes.join('\0') ||
      grant(baseline!, 'EVOLUTION_EVALUATION') === null ||
      grant(candidate!, 'EVOLUTION_EVALUATION') === null ||
      binding.purposes.some((purpose) => grant(candidate!, purpose) === null)
    )
      throw new EvolutionCommandConflict();
    const busy = this.repository.modelRouteBusy(baseline!.profileId);
    if (busy.length > 0) throw new ModelRouteBusy(busy);
    return binding;
  }

  protected requireInheritedModelRoute(candidateId: string, profileId: string, previousApprovalId: string | null) {
    const control = this.modelRouteUserControl;
    const programme = this.repository.findProgramme(this.userId);
    const activeEvaluationId = programme === null ? null : this.repository.policyState(programme.programmeId).activeEvaluationId;
    const routeId =
      activeEvaluationId !== null && this.repository.modelRouteActivationBinding(activeEvaluationId) !== null
        ? activeEvaluationId
        : this.repository.modelRouteAncestorEvaluation(candidateId);
    const route = routeId === null ? null : this.repository.modelRouteActivationBinding(routeId);
    const activation = control?.llmRoleActivation();
    const active = control?.listCognitionModelProfiles().find((profile) => profile.role === 'LLM' && profile.state === 'active');
    if (
      route === null ||
      activation?.origin !== 'EVOLUTION' ||
      previousApprovalId === null ||
      activation.activationId !== previousApprovalId ||
      active?.profileId !== profileId ||
      active.generation !== route.candidateProfile.generation ||
      profileId !== route.candidateProfile.profileId ||
      !this.validEvaluationDependencies(routeId!) ||
      !this.modelCredentialAvailable(active)
    )
      throw new EvolutionCommandConflict();
    return { profileId, generation: active.generation, activationRevision: activation.revision, previousApprovalId };
  }

  private requireRenewableModelRoute(evaluationId: string, profileId: string, previousApprovalId: string | null) {
    const binding = this.repository.modelRouteActivationBinding(evaluationId);
    const activation = this.modelRouteUserControl?.llmRoleActivation();
    const active = this.modelRouteUserControl?.listCognitionModelProfiles().find((profile) => profile.role === 'LLM' && profile.state === 'active');
    if (
      binding === null ||
      previousApprovalId === null ||
      activation?.origin !== 'EVOLUTION' ||
      activation.activationId !== previousApprovalId ||
      activation.revision !== binding.activationRevision ||
      active?.profileId !== profileId ||
      active.generation !== binding.candidateProfile.generation ||
      active.capabilityFingerprint !== binding.candidateProfile.capabilityFingerprint ||
      active.credentialFingerprint !== binding.candidateProfile.credentialFingerprint ||
      modelDestinationFingerprint(active.destination) !== binding.candidateProfile.destinationFingerprint ||
      !this.modelCredentialAvailable(active) ||
      !this.validEvaluationDependencies(evaluationId)
    )
      throw new EvolutionCommandConflict();
    return { profileId, generation: active.generation, activationRevision: activation.revision, previousApprovalId };
  }
}
