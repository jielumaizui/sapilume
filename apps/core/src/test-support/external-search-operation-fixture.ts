import { randomUUID } from 'node:crypto';
import type { ExternalEvidenceQueryPlan } from '../modules/cognition/external-evidence-query-plan.js';
import type { EvidenceGapRecord } from '../modules/cognition/evidence-gap-contract.js';
import { evidenceGapSourceCutDigest } from '../modules/cognition/evidence-gap-digest.js';
import type { ExternalSearchAuthorization } from '../modules/data-lifecycle/external-search-authorization.js';
import type { ExternalSearchProfile } from '../modules/user-control/external-search-profile-contract.js';
import type { SqliteSourceExternalSearchRepository } from '../adapters/sqlite/source-external-search-repository.js';

const nowMs = Date.UTC(2026, 8, 23, 3, 0, 0);
const digest = (character: string) => character.repeat(64);

export function externalSearchAuthorizationFixture(searchProfile: ExternalSearchProfile): ExternalSearchAuthorization {
  return {
    authorizationId: randomUUID(),
    userId: 'user-1',
    generation: 1,
    state: 'ACTIVE',
    scope: {
      allowedGapTargetKinds: ['USER_REQUEST', 'STANDARD_REQUIREMENT'],
      queryPayloadClass: 'PUBLIC_ABSTRACTED_GAP_V1',
      allowRawUserTerms: false,
      providerApiDestinationFingerprint: searchProfile.destinationFingerprint,
      resultFetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      hostAllowlist: [],
      allowedMediaTypes: ['text/html', 'text/plain', 'application/pdf'],
      maxRepresentationBytes: 1024,
      retentionPolicy: { kind: 'EXCERPT', maxDurationDays: 30 },
      validUntilMs: null,
    },
    scopeDigest: digest('b'),
    searchPermissionId: 'search-grant',
    fetchPermissionId: 'fetch-grant',
    approvalEvidenceSpanId: 'approval-span',
    approvalCommandId: randomUUID(),
    profileId: searchProfile.profileId,
    profileGeneration: searchProfile.generation,
    dataPermissionGeneration: 2,
    deletionGeneration: 0,
    restoreEpoch: 0,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    revokedAtMs: null,
  };
}

function gap(index: number): EvidenceGapRecord {
  return {
    gapId: randomUUID(),
    target: {
      kind: 'USER_REQUEST',
      judgmentRevisionId: `revision-${index}`,
      requirementOrdinal: 0,
      userEvidenceSpanId: `span-${index}`,
      situationDigest: null,
    },
    requirement: {
      role: 'SUPPORT',
      description: 'Independent public evidence',
      requiresObjectiveObservation: false,
      acceptableSourceKindIds: ['WEB'],
      minIndependentGroups: 1,
    },
    applicability: {
      summary: 'Public evidence for this request',
      activities: [],
      objects: [],
      toolsTechnologies: [],
      environments: [],
      audiences: [],
    },
    state: 'OPEN',
    sourceCutDigest: evidenceGapSourceCutDigest([]),
    causalRootRef: `user-request:span-${index}`,
    autoSearchDepth: 0,
    generation: 1,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
}

function plan(target: EvidenceGapRecord, automatic = false): ExternalEvidenceQueryPlan {
  return {
    planId: randomUUID(),
    planGeneration: 1,
    parentPlanRef: null,
    gapId: target.gapId,
    gapGeneration: target.generation,
    causalRootRef: target.causalRootRef,
    autoSearchDepth: 0,
    checkpointId: randomUUID(),
    checkpointOrdinal: automatic ? 3 : null,
    rollingSummaryRef: automatic ? randomUUID() : null,
    rollingSummaryDigest: automatic ? digest('f') : null,
    publicQueryApprovalCommandId: automatic ? randomUUID() : null,
    rounds: [
      {
        ordinal: 1,
        publicQuestion: 'What public evidence supports this requirement?',
        maxResults: 5,
        queryDigest: digest('d'),
        prerequisiteRoundRef: null,
        reformulationReason: null,
      },
    ],
    requiredSourceKindIds: ['WEB'],
    excludedSensitiveTerms: [],
    freshnessRequirement: 'CURRENT_PUBLIC_EVIDENCE',
    maxFetches: 5,
    maxProviderSendIntents: 2,
    planVersion: 1,
    deleteGeneration: 0,
    retentionClass: 'LOCAL_PROTECTED_QUERY',
    createdAtMs: nowMs,
    canonicalDigest: digest('e'),
  };
}

export function createExternalSearchOperation(
  repository: SqliteSourceExternalSearchRepository,
  searchProfile: ExternalSearchProfile,
  index: number,
  input: { automatic?: boolean; role?: 'SUPPORT' | 'CHALLENGE'; slot?: number; atMs?: number; causalRootRef?: string } = {},
) {
  const initial = gap(index);
  const target = {
    ...initial,
    causalRootRef: input.causalRootRef ?? initial.causalRootRef,
    ...(input.role === undefined ? {} : { requirement: { ...initial.requirement, role: input.role } }),
  };
  return repository.createOperation({
    userId: 'user-1',
    gap: target,
    plan: plan(target, input.automatic ?? false),
    profile: searchProfile,
    authorization: externalSearchAuthorizationFixture(searchProfile),
    credentialSlotOrdinal: input.slot ?? 1,
    maximumFetchBytes: 5 * 1024,
    automatic: input.automatic ?? false,
    nowMs: input.atMs ?? nowMs,
  });
}

export function externalSearchProfileFixture(input: { remainingCredits?: number; slotCount?: 1 | 2 | 3 } = {}): ExternalSearchProfile {
  return {
    profileId: randomUUID(),
    generation: 1,
    restoreEpoch: 0,
    enabled: true,
    providerAdapterId: 'TAVILY_SEARCH_V1',
    destinationFingerprint: 'sha256:cd7e765e5d792cc49ea23bd65054a5060d32a93ccbb5593260f30399bfc833ce',
    searchDepth: 'BASIC',
    topic: 'GENERAL',
    fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
    resultHostAllowlist: [],
    redirectPolicy: 'SAME_ORIGIN_ONLY',
    credentialSlots: Array.from({ length: input.slotCount ?? 1 }, (_, index) => ({
      ordinal: index + 1,
      credentialRef: `credential-${index + 1}`,
      quotaPoolRef: 'default' as const,
      status: 'READY' as const,
    })),
    confirmedCreditAllowance: {
      observedAtMs: nowMs - 1_000,
      contractDigest: digest('a'),
      pools: [{ quotaPoolRef: 'default', remainingCredits: input.remainingCredits ?? 1_000, resetAtMs: nowMs + 86_400_000 }],
    },
    automaticSearchDailyLimit: 20,
    automaticSearchMonthlyCreditLimit: 600,
    totalSearchDailyLimit: 25,
    totalSearchMonthlyCreditLimit: 800,
    monthlyReserveCreditFloor: 200,
    maxProviderSendIntents: 2,
    maxSemanticRounds: 2,
    maxResultsPerRound: 5,
    maxFetches: 5,
    fetchRequestDailyLimit: 25,
    byteDailyLimit: 50 * 1024 * 1024,
    knownCostDailyLimitUsd: 0,
    allowUnknownCost: false,
    updatedAtMs: nowMs,
  };
}
