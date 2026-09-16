import { createHash } from 'node:crypto';
import type { SourceDeletionOperation, AgentRunDeletionOperation } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope, type DataUseGrant } from '../data-lifecycle/data-lifecycle-contract.js';
import { EVIDENCE_ANSWER_MODEL_PURPOSE } from '../context/evidence-answer-model-port.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { AgentRuntime } from '../agent-runtime/agent-runtime.js';
import type { Context, ContextSamePoolResult } from '../context/context.js';
import type { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import type { BehaviorApproval } from '../user-control/behavior-approval.js';
import type { ConfigurationCatalog } from '../../application/configuration-catalog.js';
import { freezeContextEvidenceCut, type ContextEvidenceUnit, type ContextFeedbackFact } from './context-evidence-cut.js';
import { BehaviorPolicyBundleSchema, behaviorPolicyDigest } from './behavior-policy.js';
import type { EvolutionProgramme, EvolutionRepository, FrozenContextEvaluationUnit, EvolutionDependency } from './evolution-persistence-contract.js';

export const SIGNAL_RETENTION_MS = 30 * 86_400_000;
type ReadyContextComparison = Extract<ContextSamePoolResult, { state: 'READY' }>;
type ContextUnitComparison =
  | { readonly state: 'READY'; readonly packId: string; readonly result: ReadyContextComparison }
  | { readonly state: 'INPUT_UNAVAILABLE' | 'HARD_FAILURE' | 'INVALIDATED'; readonly reason: string };

export class EvolutionCommandConflict extends Error {
  readonly code = 'EVOLUTION_COMMAND_CONFLICT';
}

export class EvolutionComparison {
  readonly participantId = 'evolution-feedback-scan';
  readonly participantName = 'EVOLUTION' as const;
  readonly lane = 'MAINTENANCE' as const;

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
  }

  invalidatePackRetention(): void {
    this.repository.invalidatePackRetention(Date.now());
  }

  invalidateCognitionWithdrawal(cognitionId: string): void {
    this.repository.invalidateCognitionWithdrawal(cognitionId, Date.now());
  }

  invalidateForNewGrant(grant: DataUseGrant): void {
    if (grant.useKind === 'MODEL_PROCESSING' && grant.scope.modelPurpose.mode === 'EXACT' && grant.scope.modelPurpose.value === EVIDENCE_ANSWER_MODEL_PURPOSE) {
      this.invalidateForQaAvailability();
    }
  }

  invalidateForQaAvailability(): void {
    if (this.context.listOnlyByUserChoice()) return;
    const programme = this.repository.findProgramme(this.userId);
    if (programme !== null) this.repository.invalidateContextForPolicyChange(programme.programmeId, 'QA_POLICY_CHANGED', Date.now());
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
    >,
    protected readonly agentRuntime: Pick<AgentRuntime, 'findRun' | 'findExposure' | 'feedback' | 'sourceFamiliesForRuns'>,
    protected readonly context: Pick<
      Context,
      'compareSamePool' | 'samePoolSourceRefs' | 'packIdForIdentity' | 'observedSelectionResources' | 'listOnlyByUserChoice'
    >,
    protected readonly dataLifecycle: Pick<
      DataLifecycle,
      'grantUse' | 'dataUseGrant' | 'checkEligibility' | 'listCurrentGrantedGrants' | 'agentRunDeletionBarrier'
    >,
    protected readonly userId: string,
    protected readonly approvals: BehaviorApproval,
    protected readonly configurationCatalog: ConfigurationCatalog,
  ) {}

  protected validEvaluationDependencies(evaluationId: string): boolean {
    for (const dependency of this.repository.evaluationDependencies(evaluationId)) {
      if (dependency.owner === 'SE' && dependency.refKind === 'SOURCE') {
        if (!this.sourceEvidence.isSourceRevisionAvailable(dependency.refId, dependency.refGeneration)) return false;
      } else if (dependency.owner === 'AR' && dependency.refKind === 'RUN') {
        const run = this.agentRuntime.findRun(dependency.refId);
        if (run === null || this.dataLifecycle.agentRunDeletionBarrier(run.runKey) !== null) return false;
      } else if (dependency.owner === 'CT' && dependency.refKind === 'PACK') {
        const frame = this.context.samePoolSourceRefs(dependency.refId);
        if (frame === null || String(frame.expiresAtMs) !== dependency.refGeneration) return false;
      } else if (dependency.owner === 'DL' && dependency.refKind === 'GRANT') {
        const grant = this.dataLifecycle.dataUseGrant(dependency.refId);
        if (grant?.state !== 'granted' || String(grant.generation) !== dependency.refGeneration) return false;
      } else return false;
    }
    return true;
  }

  protected compareContextUnit(
    unit: FrozenContextEvaluationUnit,
    programmeId: string,
    baselineOptionalBudgetPercent: 100 | 75 | 50,
    optionalBudgetPercent: 75 | 50,
  ): ContextUnitComparison {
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
    const packs = [...new Set(judgments.map((item) => item.packId).filter((pack): pack is string => pack !== null))];
    if (packs.length !== 1) return { state: 'INPUT_UNAVAILABLE', reason: 'ONE_EXACT_PACK_REQUIRED' };
    const frame = this.context.samePoolSourceRefs(packs[0]!);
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
    const compared = this.context.compareSamePool({
      packId: packs[0]!,
      runIds: unit.runIds,
      neededRevisionIds: judgments.filter((item) => item.judgment === 'NEEDED_NOT_PROVIDED').map((item) => item.cognitiveRevisionId),
      irrelevantRevisionIds: judgments.filter((item) => item.judgment === 'PROVIDED_IRRELEVANT').map((item) => item.cognitiveRevisionId),
      baselineOptionalBudgetPercent,
      optionalBudgetPercent,
    });
    return compared.state === 'READY' ? { state: 'READY', packId: packs[0]!, result: compared } : compared;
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
    const enough =
      identity.intent === 'RENEW_ACTIVE'
        ? verificationReady >= 4 && verificationReady / Math.max(units.length, 1) >= 0.8
        : trainingReady >= 8 && verificationReady >= 4 && (trainingReady + verificationReady) / Math.max(units.length, 1) >= 0.8;
    const state =
      invalidated > 0 || identity.validUntilMs <= Date.now() ? 'INVALIDATED' : hardFailures > 0 ? 'FAIL' : enough ? 'AWAITING_JUDGMENT' : 'INSUFFICIENT';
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
      if (programme === null || !programme.enabled) return { state: 'DISABLED', units: [] };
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
