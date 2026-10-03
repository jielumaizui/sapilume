import type { CapabilityPolicyContext } from './evolution-capability-contract.js';
import { BEHAVIOR_POLICY_SLOT } from './evolution-slot.js';
import { createHash } from 'node:crypto';
import type { SourceDeletionOperation, AgentRunDeletionOperation } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope, type DataUseGrant } from '../data-lifecycle/data-lifecycle-contract.js';
import { EVIDENCE_ANSWER_MODEL_PURPOSE } from '../context/evidence-answer-model-port.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { AgentRuntime } from '../agent-runtime/agent-runtime.js';
import type { Context, ContextSamePoolResult } from '../context/context.js';
import type { Cognition } from '../cognition/cognition.js';
import type { EvolutionGuidanceModelResolver } from './evolution-guidance-port.js';
import type { ContextEvaluationInputRef } from '../context/context-contract.js';
import { EvidenceAnswerRetrievalModeSchema } from '../context/evidence-answer-contract.js';
import type { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import type { BehaviorApproval } from '../user-control/behavior-approval.js';
import type { ConfigurationCatalog } from '../../application/configuration-catalog.js';
import type { UserControl } from '../user-control/user-control.js';
import type { DecisionSupportEnvelopeCommand } from '../../application/decision-support-envelope-command.js';
import type { JudgmentStandards } from '../cognition/judgment-standards.js';
import { freezeContextEvidenceCut, type ContextEvidenceUnit, type ContextFeedbackFact } from './context-evidence-cut.js';
import { BASELINE_BEHAVIOR_BUNDLE, BehaviorPolicyBundleSchema, behaviorPolicyDigest, contextQaDigest, type BehaviorPolicyBundle } from './behavior-policy.js';
import { assessContextExecution } from './context-evaluation-gate.js';
import { cognitionRetryProfileDigest } from './cognition-retry-comparison.js';
import type { EvolutionProgramme, EvolutionRepository, FrozenContextEvaluationUnit, EvolutionDependency } from './evolution-persistence-contract.js';

export const SIGNAL_RETENTION_MS = 30 * 86_400_000;
type ReadyContextComparison = Extract<ContextSamePoolResult, { state: 'READY' }>;
type ContextUnitComparison =
  | { readonly state: 'READY'; readonly packId: string; readonly result: ReadyContextComparison }
  | { readonly state: 'INPUT_UNAVAILABLE' | 'HARD_FAILURE' | 'INVALIDATED'; readonly reason: string };
type ContextUnitInput =
  | {
      readonly state: 'READY';
      readonly inputRef: Extract<ContextEvaluationInputRef, { kind: 'EXACT_SOURCE' }>;
      readonly packId: string;
      readonly expiresAtMs: number;
      readonly evidenceSources: readonly { readonly sourceId: string; readonly sourceRevisionId: string }[];
      readonly neededRevisionIds: readonly string[];
      readonly irrelevantRevisionIds: readonly string[];
      readonly reasonCodes: readonly string[];
    }
  | {
      readonly state: 'READY';
      readonly inputRef: Extract<ContextEvaluationInputRef, { kind: 'CONTROLLED_NEW' }>;
      readonly expiresAtMs: number;
      readonly evidenceSources: readonly { readonly sourceId: string; readonly sourceRevisionId: string }[];
      readonly neededRevisionIds: readonly string[];
      readonly irrelevantRevisionIds: readonly string[];
      readonly reasonCodes: readonly string[];
    }
  | { readonly state: 'INPUT_UNAVAILABLE' | 'INVALIDATED'; readonly reason: string };

export class EvolutionCommandConflict extends Error {
  readonly code = 'EVOLUTION_COMMAND_CONFLICT';
}

export class EvolutionInputUnavailable extends Error {
  readonly code = 'EVOLUTION_INPUT_UNAVAILABLE';
}

export class ModelRouteBusy extends Error {
  readonly code = 'MODEL_ROUTE_BUSY';
  constructor(readonly operations: readonly string[]) {
    super('The current model still has unfinished Cognition or Context work');
  }
}

export class EvolutionComparison {
  applySourceDeletion(operation: SourceDeletionOperation): boolean {
    return this.repository.deleteSourceSignals(operation.sourceId, 100);
  }

  applyAgentRunDeletion(operation: AgentRunDeletionOperation): boolean {
    return this.repository.deleteRunSignals(operation.runId, 100);
  }

  invalidateForFeedbackChange(sourceId: string, runIds: readonly string[]): void {
    this.repository.transact(() => {
      const nowMs = Date.now();
      this.repository.invalidateDependencies({
        owner: 'SE',
        refKind: 'SOURCE',
        refId: sourceId,
        reasonCode: 'FEEDBACK_REVISED',
        nowMs,
      });
      for (const runId of new Set(runIds)) {
        this.repository.invalidateDependencies({
          owner: 'AR',
          refKind: 'RUN',
          refId: runId,
          reasonCode: 'FEEDBACK_GROUP_CHANGED',
          nowMs,
        });
      }
    });
  }

  invalidateSource(sourceId: string): void {
    this.repository.invalidateDependencies({
      owner: 'SE',
      refKind: 'SOURCE',
      refId: sourceId,
      reasonCode: 'SOURCE_DELETED',
      nowMs: Date.now(),
    });
  }

  invalidateRun(runId: string): void {
    this.repository.invalidateDependencies({
      owner: 'AR',
      refKind: 'RUN',
      refId: runId,
      reasonCode: 'RUN_DELETED',
      nowMs: Date.now(),
    });
  }

  invalidateGrant(permissionId: string): void {
    this.repository.invalidateDependencies({
      owner: 'DL',
      refKind: 'GRANT',
      refId: permissionId,
      reasonCode: 'EVOLUTION_USE_REVOKED',
      nowMs: Date.now(),
    });
    const grant = this.dataLifecycle.dataUseGrant(permissionId);
    if (grant !== null && this.changesProductionContextModel(grant)) this.invalidateForContextConfiguration();
  }

  invalidatePackRetention(): void {
    this.repository.invalidatePackRetention(Date.now());
  }

  invalidateCognitionWithdrawal(cognitionId: string): void {
    this.repository.invalidateCognitionWithdrawal(cognitionId, Date.now());
  }

  invalidateForNewGrant(grant: DataUseGrant): void {
    if (this.changesProductionContextModel(grant)) this.invalidateForContextConfiguration();
  }

  private changesProductionContextModel(grant: DataUseGrant): boolean {
    return (
      grant.useKind === 'MODEL_PROCESSING' &&
      grant.scope.modelPurpose.mode === 'EXACT' &&
      [EVIDENCE_ANSWER_MODEL_PURPOSE, 'EMBEDDING_QUERY', 'RERANK'].includes(grant.scope.modelPurpose.value)
    );
  }

  invalidateForQaAvailability(): void {
    if (this.context.listOnlyByUserChoice()) return;
    const programme = this.repository.findProgramme(this.userId);
    if (programme !== null) this.repository.invalidateContextForPolicyChange(programme.programmeId, 'QA_POLICY_CHANGED', Date.now());
  }

  invalidateForManualModelChange(): void {
    const programme = this.repository.findProgramme(this.userId);
    if (programme !== null) this.repository.invalidateForManualModelChange(programme.programmeId, Date.now());
  }

  invalidateModelProfile(profileId: string): void {
    this.repository.invalidateDependencies({
      owner: 'UC',
      refKind: 'MODEL_PROFILE',
      refId: profileId,
      reasonCode: 'MODEL_PROFILE_CHANGED',
      nowMs: Date.now(),
    });
  }

  invalidateForContextConfiguration(): void {
    const programme = this.repository.findProgramme(this.userId);
    if (programme !== null) this.repository.invalidateContextForPolicyChange(programme.programmeId, 'CONTEXT_CONFIGURATION_CHANGED', Date.now());
  }

  constructor(
    protected readonly repository: EvolutionRepository,
    protected readonly sourceEvidence: Pick<
      SourceEvidence,
      | 'runFeedback'
      | 'inspectSource'
      | 'isSourceRevisionAvailable'
      | 'readPairedJudgment'
      | 'readAcceptabilityJudgment'
      | 'readNudgeFeedback'
      | 'readEvolutionFeedbackHeaders'
      | 'readEvolutionFeedbackHeader'
      | 'readEvolutionFeedback'
      | 'readEvolutionCorrection'
    >,
    protected readonly agentRuntime: Pick<AgentRuntime, 'findRun' | 'findExposure' | 'feedback' | 'sourceFamiliesForRuns' | 'sourceNativeSessionKeys'>,
    protected readonly context: Pick<
      Context,
      | 'compareSamePool'
      | 'samePoolSourceRefs'
      | 'evaluationRouteFacts'
      | 'packIdForIdentity'
      | 'observedSelectionResources'
      | 'listOnlyByUserChoice'
      | 'prepareEvaluationCut'
      | 'rerankEvaluationArm'
      | 'evaluationInputRef'
      | 'previewEvaluationArm'
      | 'evaluationQaPlan'
      | 'evaluationQaPlanForMode'
      | 'runEvaluationQualificationCase'
      | 'saveEvaluationQualification'
      | 'qualifyEvidenceAnswer'
      | 'listEvaluationQaFrames'
    >,
    protected readonly dataLifecycle: Pick<
      DataLifecycle,
      'grantUse' | 'dataUseGrant' | 'checkEligibility' | 'listCurrentGrantedGrants' | 'agentRunDeletionBarrier'
    >,
    protected readonly userId: string,
    protected readonly approvals: BehaviorApproval,
    protected readonly configurationCatalog: ConfigurationCatalog,
    protected readonly decisionSupportEnvelope: Pick<
      DecisionSupportEnvelopeCommand,
      'current' | 'effectiveScope' | 'isEnabled' | 'withinScope' | 'deriveAuthorization' | 'authorizationStillValid'
    >,
    protected readonly judgmentStandards: Pick<JudgmentStandards, 'read'>,
    protected readonly cognition?: Pick<
      Cognition,
      | 'readEvolutionCorrectionIdentity'
      | 'readEvolutionFailureTraces'
      | 'readEvolutionFailureTracesAfter'
      | 'readModelRouteTraces'
      | 'configuredInterpretationMaxRounds'
      | 'previewInterpretation'
    >,
    protected readonly guidanceModelResolver?: EvolutionGuidanceModelResolver,
    protected readonly currentCognitionModelIdentity?: () => {
      readonly profileId: string;
      readonly profileGeneration: number;
      readonly destinationFingerprint: string;
      readonly capabilityFingerprint: string;
    } | null,
    protected readonly modelRouteUserControl?: Pick<
      UserControl,
      'listCognitionModelProfiles' | 'llmRoleActivation' | 'activateEvaluatedLlm' | 'rebindEvaluatedLlm' | 'restoreApprovedModelProfile'
    >,
    protected readonly modelCredentialPresent?: (account: string) => boolean,
    protected readonly scanCapabilityGaps?: (programmeId: string, nowMs: number) => boolean,
    protected readonly capabilityPolicy?: CapabilityPolicyContext,
  ) {}

  protected cognitionBindingCurrent(evaluationId: string): boolean {
    const candidate = this.repository.activationCandidate(this.userId, evaluationId);
    if (candidate === null) return false;
    if (candidate.target === 'SAPILUME_LLM_ROUTE_V1') {
      const binding = this.repository.modelRouteActivationBinding(evaluationId);
      const current = this.currentCognitionModelIdentity?.();
      return (
        binding !== null &&
        current !== null &&
        current !== undefined &&
        current.profileId === binding.candidateProfile.profileId &&
        current.profileGeneration === binding.candidateProfile.generation &&
        current.capabilityFingerprint === binding.candidateProfile.capabilityFingerprint &&
        current.destinationFingerprint === binding.candidateProfile.destinationFingerprint
      );
    }
    const cognition = BehaviorPolicyBundleSchema.parse(JSON.parse(candidate.bundleJson)).cognition;
    if (cognition.guidanceText === '' && cognition.maxRetryRounds === null) return true;
    const current = this.currentCognitionModelIdentity?.();
    if (current === null || current === undefined) return false;
    if (candidate.target === 'CONTEXT_SELECTION_V1') {
      const routeId =
        this.repository.modelRouteActivationBinding(evaluationId) === null ? this.repository.modelRouteAncestorEvaluation(candidate.candidateId) : evaluationId;
      const route = routeId === null ? null : this.repository.modelRouteActivationBinding(routeId);
      if (route !== null)
        return (
          current.profileId === route.candidateProfile.profileId &&
          current.profileGeneration === route.candidateProfile.generation &&
          current.capabilityFingerprint === route.candidateProfile.capabilityFingerprint &&
          current.destinationFingerprint === route.candidateProfile.destinationFingerprint &&
          routeId !== null &&
          this.validEvaluationDependencies(routeId) &&
          (candidate.intent !== 'RENEW_ACTIVE' ||
            (cognition.guidanceText === '' && cognition.maxRetryRounds === null) ||
            (candidate.profileBindingDigest === cognitionRetryProfileDigest(current) &&
              candidate.cognitionUserMaxRounds === this.cognition?.configuredInterpretationMaxRounds()))
        );
    }
    if (candidate.intent === 'RENEW_ACTIVE' || candidate.intent === 'REQUALIFY_SUSPENDED')
      return (
        candidate.profileBindingDigest === cognitionRetryProfileDigest(current) &&
        candidate.cognitionUserMaxRounds === this.cognition?.configuredInterpretationMaxRounds()
      );
    const supports = this.repository.cognitionSupportEvaluations(candidate.candidateId);
    const ids = [cognition.guidanceText === '' ? null : supports.guidance, cognition.maxRetryRounds === null ? null : supports.retry];
    if ((cognition.guidanceText !== '' && supports.guidance === null) || (cognition.maxRetryRounds !== null && supports.retry === null)) return false;
    return ids.every((id) => {
      if (id === null) return true;
      const support = this.repository.activationCandidate(this.userId, id);
      return (
        support !== null &&
        support.profileBindingDigest === cognitionRetryProfileDigest(current) &&
        support.cognitionUserMaxRounds === this.cognition?.configuredInterpretationMaxRounds()
      );
    });
  }

  protected suspendChangedCognitionPolicy(programmeId: string, nowMs: number): void {
    const policy = this.repository.policyState(programmeId, BEHAVIOR_POLICY_SLOT);
    if (policy.state !== 'ACTIVE' || policy.activeEvaluationId === null) return;
    const active = this.repository.activeBehaviorPolicy(this.userId, nowMs);
    if (active === null || (active.bundle.cognition.guidanceText === '' && active.bundle.cognition.maxRetryRounds === null)) return;
    if (this.cognitionBindingCurrent(policy.activeEvaluationId)) return;
    if (
      this.repository.suspendBehaviorPolicyForBinding({
        programmeId,
        evaluationId: policy.activeEvaluationId,
        expectedPolicyRevision: policy.revision,
        reasonCode: 'COGNITION_BINDING_CHANGED',
        nowMs,
      })
    ) {
      const shadow = this.repository.currentShadow(programmeId);
      if (shadow !== null) this.repository.cancelShadow({ programmeId, shadowId: shadow.shadowId, reasonCode: 'BASELINE_CHANGED', nowMs });
    }
  }

  protected validEvaluationDependencies(evaluationId: string, previousPolicy = false): boolean {
    let profiles: ReturnType<UserControl['listCognitionModelProfiles']> | undefined;
    for (const dependency of this.repository.evaluationDependencies(evaluationId)) {
      if (dependency.owner === 'SE' && dependency.refKind === 'SOURCE') {
        if (!this.sourceEvidence.isSourceRevisionAvailable(dependency.refId, dependency.refGeneration)) return false;
      } else if (dependency.owner === 'AR' && dependency.refKind === 'RUN') {
        const run = this.agentRuntime.findRun(dependency.refId);
        if (run === null || this.dataLifecycle.agentRunDeletionBarrier(run.runKey) !== null) return false;
      } else if (dependency.owner === 'CT' && dependency.refKind === 'PACK') {
        const frame = this.context.samePoolSourceRefs(dependency.refId);
        if (frame === null || String(frame.expiresAtMs) !== dependency.refGeneration) {
          const evaluation = this.repository.evaluationSummary(this.userId, evaluationId);
          const programme = this.repository.findProgramme(this.userId);
          const policy = programme === null ? null : this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
          if (
            Number(dependency.refGeneration) > Date.now() ||
            evaluation?.target !== 'DECISION_SUPPORT_DELIVERY_V1' ||
            evaluation.state !== 'PASS' ||
            (!previousPolicy && (policy?.state !== 'ACTIVE' || policy.activeEvaluationId !== evaluationId))
          )
            return false;
        }
      } else if (dependency.owner === 'CG' && dependency.refKind === 'COMMAND') {
        if (this.cognition?.readEvolutionCorrectionIdentity(dependency.refId)?.successorRevisionId !== dependency.refGeneration) return false;
      } else if (dependency.owner === 'CG' && dependency.refKind === 'JUDGMENT_STANDARD') {
        const standard = this.judgmentStandards.read(dependency.refId);
        if (standard?.revisionId !== dependency.refGeneration || standard.projection.eligibility !== 'ELIGIBLE') return false;
      } else if (dependency.owner === 'DL' && dependency.refKind === 'GRANT') {
        const grant = this.dataLifecycle.dataUseGrant(dependency.refId);
        if (grant?.state !== 'granted' || String(grant.generation) !== dependency.refGeneration) return false;
      } else if (dependency.owner === 'UC' && dependency.refKind === 'MODEL_PROFILE') {
        profiles ??= this.modelRouteUserControl?.listCognitionModelProfiles() ?? [];
        const profile = profiles.find((entry) => entry.profileId === dependency.refId);
        if (
          profile === undefined ||
          profile.role !== 'LLM' ||
          !['verified', 'active'].includes(profile.state) ||
          profile.capabilityFingerprint === null ||
          String(profile.generation) !== dependency.refGeneration
        )
          return false;
      } else return false;
    }
    return true;
  }

  protected contextPolicyQaStatus(evaluationId: string, bundle: BehaviorPolicyBundle): 'QUALIFIED' | 'EXPIRED' | 'INVALID' {
    const digest = contextQaDigest(bundle);
    const route = this.repository.modelRouteActivationBinding(evaluationId);
    if (route !== null)
      return route.purposes.includes('EVIDENCE_ANSWER') ? this.candidateQaStatus(evaluationId, digest, undefined, route.candidateProfile) : 'QUALIFIED';
    if (digest === behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE)) return 'QUALIFIED';
    const supportId = this.repository.contextQaEvaluationId(evaluationId);
    if (supportId === null) return 'INVALID';
    const support = this.repository.evaluationSummary(this.userId, supportId);
    if (
      support === null ||
      support.state !== 'PASS' ||
      support.validUntilMs <= Date.now() ||
      support.bundleJson === null ||
      contextQaDigest(BehaviorPolicyBundleSchema.parse(JSON.parse(support.bundleJson))) !== digest
    )
      return 'INVALID';
    return this.candidateQaStatus(supportId, digest);
  }

  protected candidateQaReady(
    evaluationId: string,
    payloadDigest: string,
    split?: 'TRAINING',
    profileRef?: { readonly profileId: string; readonly generation: number },
  ): boolean {
    return this.candidateQaStatus(evaluationId, payloadDigest, split, profileRef) === 'QUALIFIED';
  }

  protected candidateQaStatus(
    evaluationId: string,
    payloadDigest: string,
    split?: 'TRAINING',
    profileRef?: { readonly profileId: string; readonly generation: number },
  ): 'QUALIFIED' | 'EXPIRED' | 'INVALID' {
    const listOnly = this.context.listOnlyByUserChoice();
    const results = this.repository.contextCandidateQaRows(evaluationId).filter((row) => split === undefined || row.split === split);
    if (results.length === 0) return 'INVALID';
    const plans = new Map<string, ReturnType<Context['evaluationQaPlanForMode']>>();
    let checked = 0;
    let expired = false;
    for (const row of results) {
      if (row.present === 0) continue;
      const kind = row.kind;
      if (kind === 'LIST_ONLY') {
        if (!listOnly) return 'INVALID';
        checked += 1;
        continue;
      }
      if (kind !== 'ANSWER' && kind !== 'ABSTAIN') return 'INVALID';
      if (listOnly) return 'INVALID';
      const mode = EvidenceAnswerRetrievalModeSchema.safeParse(row.mode);
      if (!mode.success) return 'INVALID';
      let plan = plans.get(mode.data);
      if (plan === undefined) {
        plan = this.context.evaluationQaPlanForMode(mode.data, payloadDigest, profileRef);
        plans.set(mode.data, plan);
      }
      if (plan.state !== 'QUALIFIED' && plan.state !== 'READY') return 'INVALID';
      if (plan.bindingDigest !== row.bindingDigest || row.providerFingerprintPresent !== 1 || (plan.providerFingerprint ?? null) !== row.providerFingerprint)
        return 'INVALID';
      if (plan.state === 'READY') {
        if (!plan.expiredQualification) return 'INVALID';
        expired = true;
      }
      checked += 1;
    }
    return checked === 0 ? 'INVALID' : expired ? 'EXPIRED' : 'QUALIFIED';
  }

  protected compareContextUnit(
    unit: FrozenContextEvaluationUnit,
    programmeId: string,
    baselineOptionalBudgetPercent: 100 | 75 | 50,
    optionalBudgetPercent: 75 | 50,
  ): ContextUnitComparison {
    const input = this.contextUnitInput(unit, programmeId);
    if (input.state !== 'READY') return input;
    if (input.inputRef.kind !== 'EXACT_SOURCE') return { state: 'INPUT_UNAVAILABLE', reason: 'CONTROLLED_REQUIRES_FULL_PREVIEW' };
    const compared = this.context.compareSamePool({
      packId: input.inputRef.packId,
      runIds: unit.runIds,
      neededRevisionIds: input.neededRevisionIds,
      irrelevantRevisionIds: input.irrelevantRevisionIds,
      baselineOptionalBudgetPercent,
      optionalBudgetPercent,
    });
    return compared.state === 'READY' ? { state: 'READY', packId: input.inputRef.packId, result: compared } : compared;
  }

  protected contextUnitInput(unit: FrozenContextEvaluationUnit, programmeId: string): ContextUnitInput {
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
        return { state: 'INVALIDATED', reason: 'CONTROLLED_SOURCE_UNAVAILABLE' };
      for (const sourceId of [controlled.sourceId, controlled.commandSourceId]) {
        const access = this.dataLifecycle.checkEligibility({
          useKind: 'EVOLUTION_ANALYSIS',
          userId: this.userId,
          scope: exactDataUseScope({ operation: programmeId, source: sourceId, agent: controlled.agentRegistrationId }),
        });
        if (!access.eligible || access.matchedGrants.length !== 1) return { state: 'INVALIDATED', reason: 'EVOLUTION_USE_REVOKED' };
      }
      return {
        state: 'READY',
        inputRef: {
          kind: 'CONTROLLED_NEW',
          sourceId: controlled.sourceId,
          sourceRevisionId: controlled.sourceRevisionId,
          evidenceSpanId: controlled.evidenceSpanId,
          agentRegistrationId: controlled.agentRegistrationId,
          maxItems: controlled.maxItems,
          outputBudgetChars: controlled.outputBudgetChars,
          expiresAtMs: controlled.expiresAtMs,
        },
        expiresAtMs: controlled.expiresAtMs,
        evidenceSources: [
          { sourceId: controlled.sourceId, sourceRevisionId: controlled.sourceRevisionId },
          { sourceId: controlled.commandSourceId, sourceRevisionId: controlled.commandSourceRevisionId },
        ],
        neededRevisionIds: [],
        irrelevantRevisionIds: [],
        reasonCodes: [],
      };
    }
    const feedback = [];
    for (const ref of unit.feedbackRefs) {
      const header = this.sourceEvidence.readEvolutionFeedbackHeader(ref.sourceRef);
      if (header === null || header.sourceRevisionId !== ref.sourceVersion) {
        return { state: 'INVALIDATED', reason: 'FEEDBACK_REVISION_CHANGED' };
      }
      for (const runId of unit.runIds) {
        const run = this.agentRuntime.findRun(runId);
        if (run === null || this.dataLifecycle.agentRunDeletionBarrier(run.runKey) !== null) {
          return { state: 'INVALIDATED', reason: 'RUN_UNAVAILABLE' };
        }
        if (
          !this.dataLifecycle.checkEligibility({
            useKind: 'EVOLUTION_ANALYSIS',
            userId: this.userId,
            scope: exactDataUseScope({ operation: programmeId, source: header.sourceId, agent: run.agentRegistrationId }),
          }).eligible
        )
          return { state: 'INVALIDATED', reason: 'EVOLUTION_USE_REVOKED' };
      }
      const body = this.sourceEvidence.readEvolutionFeedback(ref.sourceRef);
      if (body === null) return { state: 'INVALIDATED', reason: 'FEEDBACK_CONTENT_UNAVAILABLE' };
      feedback.push(body);
    }
    const judgments = feedback.flatMap((entry) => entry.itemJudgments);
    if (unit.packId !== undefined && (feedback.length !== 0 || unit.runIds.length !== 1)) {
      return { state: 'INPUT_UNAVAILABLE', reason: 'SHADOW_PACK_BINDING_INVALID' };
    }
    const packs = new Set(judgments.map((item) => item.packId).filter((pack): pack is string => pack !== null));
    if (unit.packId !== undefined) packs.add(unit.packId);
    for (const entry of feedback) {
      if (entry.primaryExposureId === null) continue;
      const exposure = this.agentRuntime.findExposure(entry.primaryExposureId);
      if (exposure === null || !unit.runIds.includes(exposure.runId) || exposure.contextPackIdentity === null) {
        return { state: 'INPUT_UNAVAILABLE', reason: 'EXACT_EXPOSURE_UNAVAILABLE' };
      }
      const packId = this.context.packIdForIdentity(exposure.contextPackIdentity, exposure.runId);
      if (packId === null) return { state: 'INPUT_UNAVAILABLE', reason: 'PACK_FRAME_UNAVAILABLE' };
      packs.add(packId);
    }
    if (packs.size !== 1) return { state: 'INPUT_UNAVAILABLE', reason: 'ONE_EXACT_PACK_REQUIRED' };
    const packId = [...packs][0]!;
    const frame = this.context.samePoolSourceRefs(packId);
    if (frame === null || !unit.runIds.includes(frame.runId)) {
      return { state: 'INPUT_UNAVAILABLE', reason: 'PACK_FRAME_UNAVAILABLE' };
    }
    for (const evidenceSource of frame.evidenceSources) {
      for (const runId of unit.runIds) {
        const run = this.agentRuntime.findRun(runId);
        if (run === null) return { state: 'INVALIDATED', reason: 'RUN_UNAVAILABLE' };
        const access = this.dataLifecycle.checkEligibility({
          useKind: 'EVOLUTION_ANALYSIS',
          userId: this.userId,
          scope: exactDataUseScope({
            operation: programmeId,
            source: evidenceSource.sourceId,
            agent: run.agentRegistrationId,
          }),
        });
        if (!access.eligible || access.matchedGrants.length !== 1) {
          return { state: 'INVALIDATED', reason: 'EVIDENCE_USE_UNAVAILABLE' };
        }
      }
    }
    return {
      state: 'READY',
      inputRef: { kind: 'EXACT_SOURCE', packId },
      packId,
      expiresAtMs: frame.expiresAtMs,
      evidenceSources: frame.evidenceSources,
      neededRevisionIds: judgments.filter((item) => item.judgment === 'NEEDED_NOT_PROVIDED').map((item) => item.cognitiveRevisionId),
      irrelevantRevisionIds: judgments.filter((item) => item.judgment === 'PROVIDED_IRRELEVANT').map((item) => item.cognitiveRevisionId),
      reasonCodes: [...new Set(feedback.flatMap((entry) => entry.reasonCodes))],
    };
  }

  protected evaluateFrozenContext(evaluationId: string): {
    readonly state: 'AWAITING_JUDGMENT' | 'FAIL' | 'INSUFFICIENT' | 'INVALIDATED';
    readonly counts: {
      readonly total: number;
      readonly trainingReady: number;
      readonly verificationReady: number;
      readonly inputUnavailable: number;
      readonly hardFailures: number;
      readonly invalidated: number;
    };
  } {
    const identity = this.repository.contextEvaluationIdentity(evaluationId);
    if (identity === null) throw new Error('EVOLUTION_EVALUATION_IDENTITY_MISSING');
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(identity.bundleJson));
    if (
      behaviorPolicyDigest(bundle) !== identity.payloadDigest ||
      (bundle.context.optionalBudgetPercent !== 75 && bundle.context.optionalBudgetPercent !== 50)
    ) {
      throw new Error('EVOLUTION_CANDIDATE_BINDING_INVALID');
    }
    const units = this.repository.contextEvaluationUnits(evaluationId);
    let trainingReady = 0;
    let verificationReady = 0;
    let inputUnavailable = 0;
    let hardFailures = 0;
    let invalidated = 0;
    for (const unit of units) {
      const compared = this.compareContextUnit(unit, identity.programmeId, identity.baselineBudgetPercent, bundle.context.optionalBudgetPercent);
      if (compared.state !== 'READY') {
        if (compared.state === 'INPUT_UNAVAILABLE') inputUnavailable += 1;
        else if (compared.state === 'HARD_FAILURE') hardFailures += 1;
        else invalidated += 1;
        this.repository.saveContextUnitResult({
          evaluationId,
          ordinal: unit.ordinal,
          baseline: null,
          candidate: null,
          blindLeftArm: null,
          reason: compared.reason,
          expiresAtMs: null,
          dependencies: [],
        });
        continue;
      }
      const dependencies: EvolutionDependency[] = [
        {
          owner: 'CT',
          refKind: 'PACK',
          refId: compared.packId,
          refGeneration: String(compared.result.expiresAtMs),
        },
      ];
      for (const source of compared.result.evidenceSources) {
        dependencies.push({
          owner: 'SE',
          refKind: 'SOURCE',
          refId: source.sourceId,
          refGeneration: source.sourceRevisionId,
        });
        for (const runId of unit.runIds) {
          const run = this.agentRuntime.findRun(runId);
          if (run === null) throw new Error('EVOLUTION_RUN_CHANGED_DURING_EVALUATION');
          const access = this.dataLifecycle.checkEligibility({
            useKind: 'EVOLUTION_ANALYSIS',
            userId: this.userId,
            scope: exactDataUseScope({
              operation: identity.programmeId,
              source: source.sourceId,
              agent: run.agentRegistrationId,
            }),
          });
          if (!access.eligible || access.matchedGrants.length !== 1) throw new Error('EVOLUTION_GRANT_CHANGED_DURING_EVALUATION');
          const grant = access.matchedGrants[0]!;
          dependencies.push({
            owner: 'DL',
            refKind: 'GRANT',
            refId: grant.permissionId,
            refGeneration: String(grant.generation),
          });
        }
      }
      const blindLeftArm =
        identity.intent === 'RENEW_ACTIVE'
          ? null
          : createHash('sha256')
                .update(JSON.stringify([evaluationId, unit.unitId]))
                .digest()[0]! %
                2 ===
              0
            ? 'BASELINE'
            : 'CANDIDATE';
      this.repository.saveContextUnitResult({
        evaluationId,
        ordinal: unit.ordinal,
        blindLeftArm,
        baseline:
          identity.intent === 'RENEW_ACTIVE'
            ? null
            : JSON.stringify({
                kind: 'LIST_ONLY',
                content: compared.result.baselineContent,
                revisionIds: compared.result.baselineRevisionIds,
                ordinaryChars: compared.result.baselineOrdinaryChars,
              }),
        candidate: JSON.stringify({
          kind: 'LIST_ONLY',
          content: compared.result.candidateContent,
          revisionIds: compared.result.candidateRevisionIds,
          ordinaryChars: compared.result.candidateOrdinaryChars,
        }),
        reason: null,
        expiresAtMs: compared.result.expiresAtMs,
        dependencies,
      });
      if (unit.split === 'TRAINING') trainingReady += 1;
      else verificationReady += 1;
    }
    const counts = { total: units.length, trainingReady, verificationReady, inputUnavailable, hardFailures, invalidated };
    const state = assessContextExecution(counts, identity.intent, identity.validUntilMs, Date.now());
    return { state, counts };
  }

  /** Metadata-only cut input. No held-out feedback body or task text crosses this port. */
  contextCutPreview(
    nowMs: number,
    excludedRunIds: ReadonlySet<string> = new Set(),
    baselineEvaluationId: string | null = null,
    minObservedAtMs = 0,
  ):
    | {
        readonly state: 'DISABLED' | 'PERMISSION_REQUIRED' | 'INSUFFICIENT' | 'COMPONENT_TOO_LARGE' | 'GROUP_REF_LIMIT';
        readonly units: readonly ContextEvidenceUnit[];
      }
    | { readonly state: 'READY'; readonly units: readonly ContextEvidenceUnit[] } {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('EVOLUTION_CUT_TIME_INVALID');
    return this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      if (programme === null || !programme.canLearn) return { state: 'DISABLED', units: [] };
      const grants = this.dataLifecycle
        .listCurrentGrantedGrants('EVOLUTION_ANALYSIS', this.userId)
        .filter((grant) => grant.scope.operation.mode === 'EXACT' && grant.scope.operation.value === programme.programmeId);
      if (grants.length === 0) return { state: 'PERMISSION_REQUIRED', units: [] };
      const facts: ContextFeedbackFact[] = [];
      for (const signal of this.repository.listContextSignals(programme.programmeId)) {
        if (signal.expiresAtMs <= nowMs || signal.observedAtMs < minObservedAtMs) continue;
        const header = this.sourceEvidence.readEvolutionFeedbackHeader(signal.sourceRef);
        if (header === null || header.sourceRevisionId !== signal.sourceVersion) continue;
        const links = this.agentRuntime.feedback.findLinks(signal.sourceRef);
        if (
          links.length === 0 ||
          links.length > 20 ||
          links.some(
            (link) => link.sourceId !== header.sourceId || link.sourceRevisionId !== header.sourceRevisionId || link.evidenceSpanId !== header.evidenceSpanId,
          )
        )
          continue;
        if (links.some((link) => excludedRunIds.has(link.runId))) continue;
        const runs = links.map((link) => this.agentRuntime.findRun(link.runId));
        if (
          runs.some((run) => run === null || this.dataLifecycle.agentRunDeletionBarrier(run.runKey) !== null || run.policyEvaluationId !== baselineEvaluationId)
        )
          continue;
        const currentRuns = runs.filter((run): run is NonNullable<typeof run> => run !== null);
        if (
          !currentRuns.every(
            (run) =>
              this.dataLifecycle.checkEligibility({
                useKind: 'EVOLUTION_ANALYSIS',
                userId: this.userId,
                scope: exactDataUseScope({ operation: programme.programmeId, source: header.sourceId, agent: run.agentRegistrationId }),
              }).eligible,
          )
        )
          continue;
        facts.push({
          sourceRef: signal.sourceRef,
          sourceVersion: signal.sourceVersion,
          runIds: currentRuns.map((run) => run.runId),
          sessionKeys: currentRuns.map((run) => JSON.stringify(['session', run.agentRegistrationId, run.nativeSessionId])),
          observedAtMs: signal.observedAtMs,
          expiresAtMs: signal.expiresAtMs,
        });
      }
      const runIds = [...new Set(facts.flatMap((fact) => fact.runIds))];
      if (runIds.length > 2_000) return { state: 'GROUP_REF_LIMIT', units: [] };
      const sourceGroups = new Map<string, Set<string>>();
      let sourceRefCount = 0;
      for (let offset = 0; offset < runIds.length; offset += 100) {
        const familyRefs = this.agentRuntime.sourceFamiliesForRuns(runIds.slice(offset, offset + 100));
        if (familyRefs === null || sourceRefCount + familyRefs.length > 1_000) return { state: 'GROUP_REF_LIMIT', units: [] };
        sourceRefCount += familyRefs.length;
        for (const ref of familyRefs) {
          const groups = sourceGroups.get(ref.runId) ?? new Set<string>();
          groups.add(JSON.stringify(['source', ref.sourceId]));
          sourceGroups.set(ref.runId, groups);
        }
      }
      return freezeContextEvidenceCut(
        facts.map((fact) => ({
          ...fact,
          sessionKeys: [...fact.sessionKeys, ...fact.runIds.flatMap((runId) => [...(sourceGroups.get(runId) ?? [])])],
        })),
      );
    });
  }

  protected prepareScan(programme: EvolutionProgramme, grantDigest: string): number {
    if (programme.scanGrantDigest === grantDigest) return programme.scanSeSeq;
    this.repository.clearSignals(programme.programmeId);
    this.repository.resetScanForGrant(programme.programmeId, grantDigest);
    return 0;
  }
}
