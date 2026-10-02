import { createHash } from 'node:crypto';
import type { SqliteSourceExternalSearchRepository } from '../adapters/sqlite/source-external-search-repository.js';
import type { EvidenceGapRecord } from '../modules/cognition/evidence-gap-contract.js';
import { type ExternalEvidenceAdmissionEstimate, ExternalEvidenceAdmissionEstimateSchema } from '../modules/cognition/external-evidence-admission.js';
import type { ExternalEvidenceQueryPlan } from '../modules/cognition/external-evidence-query-plan.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import {
  type DataUseKind,
  type DataUseScope,
  dataUseGrantCovers,
  exactDataUseScope,
  exactEligibleDataUseGrant,
} from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { TAVILY_SEARCH_DESTINATION_FINGERPRINT } from '../modules/user-control/external-search-profile-contract.js';
import type { P5Settings } from '../modules/user-control/p5-settings.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { ExternalSearchAuthorizationCommand } from './external-search-authorization-command.js';
import type { ExternalSearchProfileCommand } from './external-search-profile-command.js';

type Denial = ExternalEvidenceAdmissionEstimate['denialReasons'][number];

/** Read-only 06A preview; unknown provider/reset/budget facts cannot become a send admission. */
export class ExternalSearchAdmissionPreview {
  constructor(
    private readonly settings: P5Settings,
    private readonly profile: ExternalSearchProfileCommand,
    private readonly authorization: ExternalSearchAuthorizationCommand,
    private readonly dataLifecycle: DataLifecycle,
    private readonly repository: SqliteSourceExternalSearchRepository,
    private readonly userId: () => string,
    private readonly modelIdentity: () => {
      profileId: string;
      profileGeneration: number;
      destinationFingerprint: string;
    } | null,
    private readonly publicQueryCurrent?: (plan: ExternalEvidenceQueryPlan, gap: EvidenceGapRecord) => boolean,
  ) {}

  forPlan(gap: EvidenceGapRecord, plan: ExternalEvidenceQueryPlan, nowMs: number): ExternalEvidenceAdmissionEstimate {
    const settings = this.settings.read();
    const profile = this.profile.read();
    const authorization = this.authorization.read();
    const generations = this.dataLifecycle.ownerGenerations();
    const reasons: Denial[] = [];
    if (!settings.p5Enabled) reasons.push('P5_DISABLED');
    if (!settings.automaticSearchEnabled) reasons.push('AUTOMATIC_SEARCH_DISABLED');
    if (profile === null) reasons.push('PROFILE_MISSING');
    else {
      if (!profile.enabled) reasons.push('PROFILE_DISABLED');
      if (!profile.credentialSlots.some((slot) => slot.status === 'READY')) reasons.push('CREDENTIAL_MISSING');
    }
    if (gap.state !== 'OPEN' || gap.generation !== plan.gapGeneration || gap.gapId !== plan.gapId) reasons.push('GAP_NOT_OPEN');
    if (!gap.requirement.acceptableSourceKindIds.includes('WEB') || gap.requirement.requiresObjectiveObservation)
      reasons.push('REQUIREMENT_NOT_PUBLIC_SEARCHABLE');
    if (gap.autoSearchDepth !== 0 || plan.autoSearchDepth !== 0) reasons.push('CAUSAL_DEPTH_LIMIT');
    const searchRemaining = 2 - this.repository.causalRootSendIntents(this.userId(), gap.causalRootRef);
    if (searchRemaining < 1) reasons.push('CAUSAL_ROOT_SEND_LIMIT');
    if (plan.acceptance?.mode === 'PUBLIC_ENVELOPE' && !this.publicQueryCurrent?.(plan, gap)) reasons.push('PUBLIC_QUERY_BASIS_DENIED');
    if (authorization === null || authorization.state !== 'ACTIVE') reasons.push('AUTHORIZATION_MISSING');
    else if (
      profile === null ||
      authorization.profileId !== profile.profileId ||
      authorization.profileGeneration !== profile.generation ||
      authorization.restoreEpoch !== profile.restoreEpoch ||
      authorization.deletionGeneration !== generations.deletionGeneration ||
      authorization.scope.providerApiDestinationFingerprint !== profile.destinationFingerprint ||
      (authorization.scope.validUntilMs !== null && authorization.scope.validUntilMs <= nowMs)
    )
      reasons.push('AUTHORIZATION_STALE');
    if (authorization?.state === 'ACTIVE') {
      if (!authorization.scope.allowedGapTargetKinds.includes(gap.target.kind)) reasons.push('GAP_SCOPE_DENIED');
      const searchScope = exactDataUseScope({
        operation: 'EXTERNAL_EVIDENCE_SEARCH',
        provider: 'TAVILY_SEARCH_V1',
        profileGeneration: authorization.profileGeneration,
        binding: 'PUBLIC_ABSTRACTED_GAP_V1',
        destinationFingerprint: authorization.scope.providerApiDestinationFingerprint,
      });
      const fetchScope = exactDataUseScope({ operation: 'EXTERNAL_EVIDENCE_FETCH', binding: authorization.scope.resultFetchEgressClass });
      if (!this.grantCovers(authorization.searchPermissionId, authorization.userId, 'EXTERNAL_SEARCH_QUERY', searchScope)) reasons.push('SEARCH_GRANT_DENIED');
      if (!this.grantCovers(authorization.fetchPermissionId, authorization.userId, 'EXTERNAL_PUBLIC_FETCH', fetchScope)) reasons.push('FETCH_GRANT_DENIED');
    }
    if (authorization?.state === 'ACTIVE' && authorization.scope.retentionPolicy.kind === 'EXCERPT') {
      const model = this.modelIdentity();
      if (model === null) reasons.push('MODEL_PROFILE_MISSING');
      else if (
        exactEligibleDataUseGrant(
          this.dataLifecycle.checkEligibility({
            useKind: 'MODEL_PROCESSING',
            userId: this.userId(),
            scope: exactDataUseScope({
              processingLocation: 'REMOTE',
              provider: model.profileId,
              profileGeneration: model.profileGeneration,
              modelRole: 'LLM',
              modelPurpose: 'EXTERNAL_EVIDENCE_RELEVANCE',
              destinationFingerprint: model.destinationFingerprint,
            }),
          }),
        ) === null
      )
        reasons.push('MODEL_RELEVANCE_GRANT_DENIED');
    }
    const providerAllowanceVerified =
      profile?.confirmedCreditAllowance !== null &&
      profile?.confirmedCreditAllowance !== undefined &&
      profile.confirmedCreditAllowance.observedAtMs <= nowMs &&
      nowMs - profile.confirmedCreditAllowance.observedAtMs <= 86_400_000 &&
      profile.confirmedCreditAllowance.pools.some((pool) => pool.resetAtMs === null || pool.resetAtMs > nowMs);
    const budget =
      profile === null ? null : this.repository.previewBudget({ userId: this.userId(), profile, automatic: plan.checkpointOrdinal !== null, nowMs });
    if (!providerAllowanceVerified) reasons.push('PROVIDER_ALLOWANCE_UNVERIFIED');
    if (budget?.circuitOpen) reasons.push('SEARCH_CIRCUIT_OPEN');
    else if (budget?.credentialSlotOrdinal === null) reasons.push('PROVIDER_ALLOWANCE_EXHAUSTED');
    if (budget === null || budget.productRequestsRemaining < searchRemaining || budget.productCreditsRemaining < searchRemaining)
      reasons.push('PRODUCT_BUDGET_UNAVAILABLE');
    const quotePayload = {
      worstCaseBasicRequests: 2 as const,
      worstCaseCredits: 2 as const,
      maxFetches: 5 as const,
      maxFetchBytes: authorization?.state === 'ACTIVE' ? authorization.scope.maxRepresentationBytes * 5 : null,
      automaticDailyRequestLimit: 20 as const,
      automaticMonthlyCreditLimit: 600 as const,
      totalDailyRequestLimit: 25 as const,
      totalMonthlyCreditLimit: 800 as const,
      monthlyUntouchableReserve: 200 as const,
      providerCreditsRemaining: budget?.providerCreditsRemaining ?? null,
      productRequestsRemaining: budget?.productRequestsRemaining ?? null,
      productCreditsRemaining: budget?.productCreditsRemaining ?? null,
      nextTrustedResetAtMs: budget?.nextTrustedResetAtMs ?? null,
      maximumKnownCostUsd: profile === null ? null : profile.knownCostDailyLimitUsd,
      validUntilMs: nowMs + 60_000,
    };
    const digest = createHash('sha256')
      .update(
        canonicalJsonScj1({
          gapId: gap.gapId,
          gapGeneration: gap.generation,
          planDigest: plan.canonicalDigest,
          profileGeneration: profile?.generation ?? null,
          authorizationGeneration: authorization?.generation ?? null,
          reasons,
          quotePayload,
        }),
        'utf8',
      )
      .digest('hex');
    return ExternalEvidenceAdmissionEstimateSchema.parse({
      gapId: gap.gapId,
      gapGeneration: gap.generation,
      planId: plan.planId,
      planDigest: plan.canonicalDigest,
      profileGeneration: profile?.generation ?? null,
      authorizationGeneration: authorization?.generation ?? null,
      destinationFingerprint: TAVILY_SEARCH_DESTINATION_FINGERPRINT,
      status: reasons.length === 0 ? 'ADMITTED' : 'DENIED',
      denialReasons: reasons,
      quote: { ...quotePayload, digest },
    });
  }

  private grantCovers(permissionId: string, userId: string, useKind: DataUseKind, scope: DataUseScope): boolean {
    const grant = this.dataLifecycle.dataUseGrant(permissionId);
    return grant?.state === 'granted' && grant.userId === userId && grant.useKind === useKind && dataUseGrantCovers(useKind, grant.scope, scope);
  }
}
