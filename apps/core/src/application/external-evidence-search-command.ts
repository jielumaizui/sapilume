import { z } from 'zod';
import type { SqliteCognitionEvidenceGapStore } from '../adapters/sqlite/cognition-evidence-gap-store.js';
import type { SqliteCognitionExternalEvidencePlanStore } from '../adapters/sqlite/cognition-external-evidence-plan-store.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SqliteSourceExternalSearchRepository } from '../adapters/sqlite/source-external-search-repository.js';
import type { ExternalEvidenceQueryPlan } from '../modules/cognition/external-evidence-query-plan.js';
import type { ExternalEvidenceRelevanceAssessor } from '../modules/cognition/external-evidence-relevance-assessor.js';
import { evidenceGapSourceCutDigest } from '../modules/cognition/evidence-gap-digest.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { dataUseGrantCovers, exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { ExternalEvidenceExecutionAccess, ExternalEvidenceExecutionCut } from '../modules/source-evidence/external-evidence-work.js';
import {
  StartExternalEvidenceSearchSchema,
  type StartExternalEvidenceSearch,
  type ExternalEvidenceSearchOperation,
} from '../modules/source-evidence/external-evidence-search.js';
import type { P5Settings } from '../modules/user-control/p5-settings.js';
import type { ExternalSearchAdmissionPreview } from './external-search-admission-preview.js';
import type { ExternalSearchAuthorizationCommand } from './external-search-authorization-command.js';
import type { ExternalSearchProfileCommand } from './external-search-profile-command.js';

/** One coordinator over existing owners; it stores no duplicate policy or execution state. */
export class ExternalEvidenceSearchCommand implements ExternalEvidenceExecutionAccess {
  constructor(
    private readonly dependencies: {
      readonly db: SqliteDatabase;
      readonly gaps: SqliteCognitionEvidenceGapStore;
      readonly plans: SqliteCognitionExternalEvidencePlanStore;
      readonly relevance: ExternalEvidenceRelevanceAssessor;
      readonly repository: SqliteSourceExternalSearchRepository;
      readonly settings: P5Settings;
      readonly profile: ExternalSearchProfileCommand;
      readonly authorization: ExternalSearchAuthorizationCommand;
      readonly dataLifecycle: DataLifecycle;
      readonly admission: ExternalSearchAdmissionPreview;
      readonly userId: () => string;
      readonly publicQueryCurrent?: (plan: ExternalEvidenceQueryPlan, gap: NonNullable<ReturnType<SqliteCognitionEvidenceGapStore['read']>>) => boolean;
    },
  ) {}

  start(raw: StartExternalEvidenceSearch): ExternalEvidenceSearchOperation {
    const input = StartExternalEvidenceSearchSchema.parse(raw);
    return this.dependencies.db.transaction(() => {
      const gap = this.dependencies.gaps.read(input.gapId);
      const plan = this.dependencies.plans.read(input.planId);
      if (
        gap === null ||
        plan === null ||
        gap.generation !== input.gapGeneration ||
        gap.state !== 'OPEN' ||
        plan.gapId !== gap.gapId ||
        plan.gapGeneration !== gap.generation ||
        plan.canonicalDigest !== input.planDigest
      )
        throw new Error('EXTERNAL_SEARCH_START_STALE');
      const estimate = this.dependencies.admission.forPlan(gap, plan, Date.now());
      if (estimate.status !== 'ADMITTED') throw new Error(`EXTERNAL_SEARCH_START_DENIED:${estimate.denialReasons.join(',')}`);
      const profile = this.dependencies.profile.read();
      const authorization = this.dependencies.authorization.read();
      if (profile === null || authorization === null) throw new Error('EXTERNAL_SEARCH_START_STALE');
      const budget = this.dependencies.repository.previewBudget({
        userId: this.dependencies.userId(),
        profile,
        automatic: plan.checkpointOrdinal !== null,
        nowMs: Date.now(),
      });
      if (!budget.available || budget.credentialSlotOrdinal === null) throw new Error('EXTERNAL_SEARCH_START_DENIED:PRODUCT_BUDGET_UNAVAILABLE');
      return this.dependencies.repository.createOperation({
        userId: this.dependencies.userId(),
        gap,
        plan,
        profile,
        authorization,
        credentialSlotOrdinal: budget.credentialSlotOrdinal,
        maximumFetchBytes: authorization.scope.maxRepresentationBytes * plan.maxFetches,
        automatic: plan.checkpointOrdinal !== null,
        nowMs: Date.now(),
      });
    });
  }

  read(operationId: string): ExternalEvidenceSearchOperation | null {
    return this.dependencies.repository.read(z.string().uuid().parse(operationId));
  }

  readForPlan(planId: string): ExternalEvidenceSearchOperation | null {
    const plan = this.dependencies.plans.read(z.string().uuid().parse(planId));
    if (plan === null) return null;
    const operation = this.dependencies.repository.readForGap(plan.gapId, plan.gapGeneration);
    return operation?.initialPlanId === planId || operation?.currentPlanId === planId ? operation : null;
  }

  results(operationId: string) {
    const id = z.string().uuid().parse(operationId);
    return this.dependencies.repository.read(id) === null ? null : this.dependencies.repository.listResults(id);
  }

  cancelQueued(reason: 'AUTOMATIC_SEARCH_DISABLED' | 'P5_DISABLED'): number {
    return this.dependencies.repository.cancelQueuedAndReserved(reason, Date.now());
  }

  settleInvalidated(nowMs: number): number {
    return this.dependencies.repository.settleInvalidated(nowMs);
  }

  assertCurrent(operation: ExternalEvidenceSearchOperation, purpose: 'SEARCH' | 'FETCH', nowMs: number): ExternalEvidenceExecutionCut {
    const settings = this.dependencies.settings.read();
    const profile = this.dependencies.profile.read();
    const authorization = this.dependencies.authorization.read();
    const gap = this.dependencies.gaps.read(operation.gapId);
    const plan = this.dependencies.plans.read(operation.currentPlanId);
    const execution = this.dependencies.repository.executionSnapshot(operation.operationId);
    const generations = this.dependencies.dataLifecycle.ownerGenerations();
    const restoreEpoch = this.restoreEpoch();
    if (
      !settings.p5Enabled ||
      !settings.automaticSearchEnabled ||
      profile === null ||
      !profile.enabled ||
      profile.profileId !== operation.profileId ||
      profile.generation !== operation.profileGeneration ||
      profile.destinationFingerprint !== operation.destinationFingerprint ||
      !profile.credentialSlots.some(
        (slot) =>
          slot.ordinal === operation.credentialSlotOrdinal &&
          slot.credentialRef === execution?.credentialRef &&
          slot.quotaPoolRef === operation.quotaPoolRef &&
          slot.status === 'READY',
      ) ||
      authorization === null ||
      authorization.state !== 'ACTIVE' ||
      authorization.authorizationId !== operation.authorizationId ||
      authorization.generation !== operation.authorizationGeneration ||
      authorization.profileId !== profile.profileId ||
      authorization.profileGeneration !== profile.generation ||
      authorization.dataPermissionGeneration !== operation.dataPermissionGeneration ||
      authorization.deletionGeneration !== operation.deletionGeneration ||
      authorization.restoreEpoch !== operation.restoreEpoch ||
      (authorization.scope.validUntilMs !== null && authorization.scope.validUntilMs <= nowMs) ||
      !authorization.scope.allowedGapTargetKinds.includes(gap?.target.kind ?? 'USER_REQUEST') ||
      gap === null ||
      gap.state !== 'OPEN' ||
      gap.generation !== operation.gapGeneration ||
      gap.target.judgmentRevisionId !== operation.judgmentRevisionId ||
      gap.causalRootRef !== operation.causalRootRef ||
      gap.autoSearchDepth !== operation.autoSearchDepth ||
      !gap.requirement.acceptableSourceKindIds.includes('WEB') ||
      gap.requirement.requiresObjectiveObservation ||
      plan === null ||
      plan.canonicalDigest !== operation.currentPlanDigest ||
      plan.gapId !== gap.gapId ||
      plan.gapGeneration !== gap.generation ||
      plan.deleteGeneration !== operation.deletionGeneration ||
      generations.deletionGeneration !== operation.deletionGeneration ||
      restoreEpoch !== operation.restoreEpoch ||
      execution === null
    )
      throw new Error('EXTERNAL_SEARCH_EXECUTION_STALE');
    if (plan.acceptance?.mode === 'PUBLIC_ENVELOPE' && !this.dependencies.publicQueryCurrent?.(plan, gap)) throw new Error('PUBLIC_SEARCH_BASIS_STALE');
    if (
      purpose === 'SEARCH' &&
      this.dependencies.repository.circuitBlocked(execution.credentialRef, operation.quotaPoolRef, operation.destinationFingerprint, nowMs)
    )
      throw new Error('EXTERNAL_SEARCH_CIRCUIT_OPEN');
    const permissionId = purpose === 'SEARCH' ? authorization.searchPermissionId : authorization.fetchPermissionId;
    const useKind = purpose === 'SEARCH' ? 'EXTERNAL_SEARCH_QUERY' : 'EXTERNAL_PUBLIC_FETCH';
    const scope =
      purpose === 'SEARCH'
        ? exactDataUseScope({
            operation: 'EXTERNAL_EVIDENCE_SEARCH',
            provider: 'TAVILY_SEARCH_V1',
            profileGeneration: profile.generation,
            binding: 'PUBLIC_ABSTRACTED_GAP_V1',
            destinationFingerprint: profile.destinationFingerprint,
          })
        : exactDataUseScope({ operation: 'EXTERNAL_EVIDENCE_FETCH', binding: authorization.scope.resultFetchEgressClass });
    const grant = this.dependencies.dataLifecycle.dataUseGrant(permissionId);
    if (grant?.state !== 'granted' || grant.userId !== authorization.userId || grant.useKind !== useKind || !dataUseGrantCovers(useKind, grant.scope, scope))
      throw new Error('EXTERNAL_SEARCH_EXECUTION_DENIED');
    return { gap, plan, profile, authorization };
  }

  assertAcceptedCutCurrent(operation: ExternalEvidenceSearchOperation): void {
    const latest = this.dependencies.repository.read(operation.operationId);
    const initialPlan = this.dependencies.plans.read(operation.initialPlanId);
    const currentPlan = this.dependencies.plans.read(operation.currentPlanId);
    const gap = this.dependencies.gaps.read(operation.gapId);
    const generations = this.dependencies.dataLifecycle.ownerGenerations();
    if (
      latest === null ||
      latest.status === 'INVALIDATED' ||
      latest.generation !== operation.generation ||
      initialPlan === null ||
      initialPlan.canonicalDigest !== operation.initialPlanDigest ||
      currentPlan === null ||
      currentPlan.canonicalDigest !== operation.currentPlanDigest ||
      gap === null ||
      gap.state !== 'OPEN' ||
      gap.generation !== operation.gapGeneration ||
      generations.deletionGeneration !== operation.deletionGeneration ||
      this.restoreEpoch() !== operation.restoreEpoch
    )
      throw new Error('EXTERNAL_SEARCH_ACCEPTED_CUT_INVALIDATED');
  }

  ensureSuccessor(input: Parameters<ExternalEvidenceExecutionAccess['ensureSuccessor']>[0]): ExternalEvidenceQueryPlan {
    return this.dependencies.plans.ensureSuccessor({
      gap: input.gap,
      expectedCurrentPlanId: input.currentPlan.planId,
      expectedCurrentPlanGeneration: input.currentPlan.planGeneration,
      roundOneResultSetDigest: input.roundOneResultSetDigest,
      reformulationReason: input.reformulationReason,
      nowMs: input.nowMs,
    });
  }

  assessRound(input: Parameters<ExternalEvidenceExecutionAccess['assessRound']>[0]) {
    return this.dependencies.relevance.assessRound({
      ...input,
      assertCurrent: (operation, nowMs) => this.assertCurrent(operation, 'FETCH', nowMs),
      assertAcceptedCutCurrent: (operation) => this.assertAcceptedCutCurrent(operation),
    });
  }

  settleTerminalGap(input: Parameters<ExternalEvidenceExecutionAccess['settleTerminalGap']>[0]): void {
    const operation = this.dependencies.repository.read(input.operationId);
    const gap = operation === null ? null : this.dependencies.gaps.read(operation.gapId);
    if (operation === null || gap === null) return;
    const coverage = this.dependencies.relevance.coverage(operation.operationId, gap.gapId, gap.requirement.minIndependentGroups, gap.requirement.role);
    if (coverage.state === 'PENDING') return;
    this.dependencies.plans.settleAssessedEvidence({
      operationId: operation.operationId,
      state: coverage.state,
      sourceCutDigest: evidenceGapSourceCutDigest(this.dependencies.plans.relations.currentGapSourceCut(gap, input.nowMs)),
      nowMs: input.nowMs,
    });
  }

  private restoreEpoch(): number {
    const epoch = this.dependencies.db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch;
    if (epoch === undefined || !Number.isSafeInteger(epoch) || epoch < 0) throw new Error('EXTERNAL_SEARCH_RESTORE_EPOCH_INVALID');
    return epoch;
  }
}
