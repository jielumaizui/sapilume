import { DurableWorkRunner } from '../../support/durable-work/durable-work-runner.js';
import { OwnerWorkRegistry } from '../../support/durable-work/owner-work-registry.js';
import { ApplicationAdmissionGate } from '../../support/request-quiescence.js';
import { GuardedPublicWebFetchAdapter } from '../../adapters/external-search/guarded-public-web-fetch-adapter.js';
import { NodePublicWebTransport } from '../../adapters/external-search/public-web-transport.js';
import { TavilySearchAdapter } from '../../adapters/external-search/tavily-search-adapter.js';
import { PublicWebPolicyError } from '../../adapters/external-search/public-web-policy.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteSourceExternalSearchRepository } from '../../adapters/sqlite/source-external-search-repository.js';
import { SqliteCognitionExternalEvidencePlanStore } from '../../adapters/sqlite/cognition-external-evidence-plan-store.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { createSourceEvidencePersistenceComposition } from '../../composition/source-evidence-persistence-composition.js';
import { TAVILY_CREDENTIAL_SERVICE } from '../../application/external-search-profile-command.js';
import { InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import type { EvidenceGapRecord } from '../cognition/evidence-gap-contract.js';
import { evidenceGapSourceCutDigest } from '../cognition/evidence-gap-digest.js';
import { ExternalEvidenceQueryPlanSchema, type ExternalEvidenceQueryPlan } from '../cognition/external-evidence-query-plan.js';
import { ExternalEvidenceRelevanceAssessor } from '../cognition/external-evidence-relevance-assessor.js';
import { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { externalEvidencePlanDigest, externalEvidenceQueryDigest } from '../cognition/external-evidence-query-plan-digest.js';
import type { ExternalSearchAuthorization } from '../data-lifecycle/external-search-authorization.js';
import {
  ExternalSearchProfileSchema,
  TAVILY_SEARCH_DESTINATION_FINGERPRINT,
  type ExternalSearchProfile,
} from '../user-control/external-search-profile-contract.js';
import { ExternalEvidenceSearchWork, type ExternalEvidenceExecutionAccess } from './external-evidence-work.js';
import { SourceEvidence } from './source-evidence.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function digest(character: string): string {
  return character.repeat(64);
}

function fixture(minIndependentGroups = 1, metadataOnly = false, twoSlots = false, independentPools = false) {
  const nowMs = Date.now();
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  runMigrations(database, defaultMigrationsDir);
  database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  const repository = new SqliteSourceExternalSearchRepository(database);
  const sourceRepository = createSourceEvidencePersistenceComposition(database, new ReadModelStore(database)).repository;
  const sourceEvidence = new SourceEvidence(sourceRepository, { deletionBarrierFor: () => null });
  const commandId = randomUUID();
  const request = sourceEvidence.runFeedback.record({
    sourceId: sourceEvidence.runFeedback.allocateSourceId(),
    userId: 'user-1',
    commandId,
    externalSearchRequestId: commandId,
    text: 'Find independent public evidence for this decision.',
    permissionGeneration: 1,
  }).record;
  const gap: EvidenceGapRecord = {
    gapId: randomUUID(),
    target: {
      kind: 'USER_REQUEST',
      judgmentRevisionId: 'revision-1',
      requirementOrdinal: 0,
      userEvidenceSpanId: request.evidenceSpanId,
      situationDigest: null,
    },
    requirement: {
      role: 'SUPPORT',
      description: 'Independent public evidence',
      acceptableSourceKindIds: ['WEB'],
      minIndependentGroups,
      requiresObjectiveObservation: false,
    },
    applicability: { summary: 'Public decision', activities: [], objects: [], toolsTechnologies: [], environments: [], audiences: [] },
    state: 'OPEN',
    sourceCutDigest: evidenceGapSourceCutDigest([]),
    causalRootRef: 'user-request:request-span-1',
    autoSearchDepth: 0,
    generation: 1,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
  const firstQuestion = 'What public evidence directly answers this request?';
  const initialPayload = {
    planId: randomUUID(),
    planGeneration: 1 as const,
    parentPlanRef: null,
    gapId: gap.gapId,
    gapGeneration: gap.generation,
    causalRootRef: gap.causalRootRef,
    autoSearchDepth: 0 as const,
    checkpointId: randomUUID(),
    checkpointOrdinal: null,
    rollingSummaryRef: null,
    rollingSummaryDigest: null,
    publicQueryApprovalCommandId: null,
    rounds: [
      {
        ordinal: 1 as const,
        publicQuestion: firstQuestion,
        maxResults: 5 as const,
        queryDigest: externalEvidenceQueryDigest(firstQuestion),
        prerequisiteRoundRef: null,
        reformulationReason: null,
      },
    ] as const,
    requiredSourceKindIds: ['WEB'] as const,
    excludedSensitiveTerms: [],
    freshnessRequirement: 'CURRENT_PUBLIC_EVIDENCE' as const,
    maxFetches: 5 as const,
    maxProviderSendIntents: 2 as const,
    planVersion: 1 as const,
    deleteGeneration: 0,
    retentionClass: 'LOCAL_PROTECTED_QUERY' as const,
    createdAtMs: nowMs,
  };
  let currentPlan: ExternalEvidenceQueryPlan = ExternalEvidenceQueryPlanSchema.parse({
    ...initialPayload,
    canonicalDigest: externalEvidencePlanDigest(initialPayload),
  });
  const profile: ExternalSearchProfile = {
    profileId: randomUUID(),
    generation: 1,
    restoreEpoch: 0,
    enabled: true,
    providerAdapterId: 'TAVILY_SEARCH_V1',
    destinationFingerprint: TAVILY_SEARCH_DESTINATION_FINGERPRINT,
    searchDepth: 'BASIC',
    topic: 'GENERAL',
    fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
    resultHostAllowlist: [],
    redirectPolicy: 'SAME_ORIGIN_ONLY',
    credentialSlots: twoSlots
      ? [
          { ordinal: 1, credentialRef: 'credential-1', quotaPoolRef: 'default', status: 'READY' },
          { ordinal: 2, credentialRef: 'credential-2', quotaPoolRef: independentPools ? 'pool-2' : 'default', status: 'READY' },
        ]
      : [{ ordinal: 1, credentialRef: 'credential-1', quotaPoolRef: 'default', status: 'READY' }],
    confirmedCreditAllowance: {
      observedAtMs: nowMs - 1,
      contractDigest: digest('c'),
      pools: [
        { quotaPoolRef: 'default', remainingCredits: 1_000, resetAtMs: nowMs + 86_400_000 },
        ...(independentPools ? [{ quotaPoolRef: 'pool-2', remainingCredits: 1_000, resetAtMs: nowMs + 86_400_000 }] : []),
      ],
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
  const authorization: ExternalSearchAuthorization = {
    authorizationId: randomUUID(),
    userId: 'user-1',
    generation: 1,
    state: 'ACTIVE',
    scope: {
      allowedGapTargetKinds: ['USER_REQUEST'],
      queryPayloadClass: 'PUBLIC_ABSTRACTED_GAP_V1',
      allowRawUserTerms: false,
      providerApiDestinationFingerprint: profile.destinationFingerprint,
      resultFetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      hostAllowlist: [],
      allowedMediaTypes: ['text/plain'],
      maxRepresentationBytes: 4_096,
      retentionPolicy: metadataOnly ? { kind: 'METADATA_ONLY' } : { kind: 'EXCERPT', maxDurationDays: 30 },
      validUntilMs: null,
    },
    scopeDigest: digest('d'),
    searchPermissionId: randomUUID(),
    fetchPermissionId: randomUUID(),
    approvalEvidenceSpanId: 'approval-span-1',
    approvalCommandId: randomUUID(),
    profileId: profile.profileId,
    profileGeneration: profile.generation,
    dataPermissionGeneration: 1,
    deletionGeneration: 0,
    restoreEpoch: 0,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    revokedAtMs: null,
  };
  const operation = repository.createOperation({
    userId: 'user-1',
    gap,
    plan: currentPlan,
    profile,
    authorization,
    credentialSlotOrdinal: 1,
    maximumFetchBytes: authorization.scope.maxRepresentationBytes * currentPlan.maxFetches,
    automatic: false,
    nowMs,
  });
  const settlements: { sourceCutDigest: string }[] = [];
  const assessRound = vi.fn(async (): Promise<Awaited<ReturnType<ExternalEvidenceExecutionAccess['assessRound']>>> => {
    const receipts = sourceEvidence.web.sourcesForOperation(operation.operationId);
    if (receipts.length === 0) return { state: 'CLOSED_UNRESOLVED' as const, reformulationReason: 'ZERO_QUALIFYING_READABLE_SOURCE' as const };
    const groups = new Set(sourceEvidence.evidenceProvenance(receipts.map((receipt) => receipt.evidenceSpanId)).items.map((item) => item.provenanceGroupKey));
    return groups.size >= gap.requirement.minIndependentGroups
      ? { state: 'ADDRESSED' as const, reformulationReason: null }
      : { state: 'PARTIALLY_ADDRESSED' as const, reformulationReason: 'SINGLE_PROVENANCE_GROUP' as const };
  });
  const access: ExternalEvidenceExecutionAccess = {
    assertCurrent: () => ({ gap, plan: currentPlan, profile, authorization }),
    assertAcceptedCutCurrent: () => undefined,
    assessRound,
    ensureSuccessor: (input) => {
      const publicQuestion = `Which independent public sources directly answer: ${currentPlan.rounds[0].publicQuestion}`.slice(0, 240);
      const roundTwo = {
        ordinal: 2 as const,
        publicQuestion,
        maxResults: 5 as const,
        queryDigest: externalEvidenceQueryDigest(publicQuestion),
        prerequisiteRoundRef: input.roundOneResultSetDigest,
        reformulationReason: input.reformulationReason,
      };
      const payload = {
        ...initialPayload,
        planId: randomUUID(),
        planGeneration: 2 as const,
        parentPlanRef: currentPlan.planId,
        rounds: [initialPayload.rounds[0], roundTwo] as const,
        createdAtMs: input.nowMs,
      };
      currentPlan = ExternalEvidenceQueryPlanSchema.parse({ ...payload, canonicalDigest: externalEvidencePlanDigest(payload) });
      return currentPlan;
    },
    settleTerminalGap: (input) => {
      expect(['COMPLETED', 'PARTIAL', 'FAILED']).toContain(repository.read(input.operationId)?.status);
      settlements.push({ sourceCutDigest: evidenceGapSourceCutDigest(sourceEvidence.web.sourcesForOperation(input.operationId)) });
    },
  };
  return { database, repository, sourceEvidence, operation, access, settlements, assessRound, gap, initialPlan: currentPlan };
}

function realRunner(work: ExternalEvidenceSearchWork) {
  const registry = new OwnerWorkRegistry();
  registry.register(work);
  return new DurableWorkRunner({
    registry,
    admissionGate: new ApplicationAdmissionGate(),
    lanes: { CAPTURE: { claimLimit: 1, concurrency: 1 }, MODEL: { claimLimit: 1, concurrency: 1 }, MAINTENANCE: { claimLimit: 1, concurrency: 1 } },
    onUnexpectedFailure: (_lane, code) => {
      throw new Error(code);
    },
  });
}

describe('ExternalEvidenceSearchWork', () => {
  it.each(['ALLOWED', 'REVOKED_SECOND', 'OUTSIDE_SCOPE'] as const)(
    'checks the requirement and WEB Source grants before assessment send: %s',
    async (change) => {
      const setup = fixture();
      setup.assessRound.mockResolvedValue({ state: 'PENDING', reformulationReason: null });
      const credentials = new InMemorySecureCredentialStore();
      await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
      const work = new ExternalEvidenceSearchWork({
        repository: setup.repository,
        access: setup.access,
        sourceEvidence: setup.sourceEvidence,
        credentials,
        search: {
          search: vi.fn().mockResolvedValue({
            outcome: 'SUCCEEDED',
            providerRequestId: null,
            actualCredits: 1,
            results: [{ title: 'Relevant report', url: 'https://evidence.example/report', snippet: 'not evidence', score: 0.9, publishedAtMs: null }],
          }),
        },
        fetch: {
          fetch: vi.fn().mockResolvedValue({
            outcome: 'READABLE',
            finalUrl: 'https://evidence.example/report',
            mediaType: 'text/plain',
            parserId: 'text',
            parserVersion: 1,
            licensingClass: 'DECLARED_CC0',
            originalBytes: Buffer.from('Exact relevant public report.'),
            canonicalBytes: Buffer.from('Exact relevant public report.'),
            warnings: [],
            redirectCount: 0,
            sendFact: 'RESPONSE_RECEIVED' as const,
          }),
        },
      });
      await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
      const lifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(setup.database, new ReadModelStore(setup.database)));
      const profileId = randomUUID();
      const destinationFingerprint = `sha256:${'e'.repeat(64)}`;
      const webSource = setup.sourceEvidence.web.sourcesForOperation(setup.operation.operationId)[0]!.sourceId;
      const basisSource = setup.sourceEvidence.evidenceProvenance([setup.gap.target.kind === 'USER_REQUEST' ? setup.gap.target.userEvidenceSpanId : ''])
        .items[0]!.sourceId;
      const sourceIds = [basisSource, webSource].sort();
      const grants: { permissionId: string; generation: number }[] = [];
      let physicalCalls = 0;
      let deniedSource: string | null = null;
      const modelCall = vi.fn(
        async (
          request: { spans: readonly { evidenceSpanId: string; bodyText: string }[] },
          options: { attempt?: { beforeSend: () => void | Promise<void> } },
        ) => {
          if (change === 'REVOKED_SECOND') lifecycle.revokeGrant(grants[1]!.permissionId);
          await options.attempt?.beforeSend();
          physicalCalls += 1;
          expect(request.spans).toHaveLength(1);
          expect(request.spans[0]?.bodyText).toBe('Exact relevant public report.');
          return { candidates: [{ evidenceSpanId: request.spans[0]!.evidenceSpanId, relation: 'SUPPORTS' as const, coverage: 'COMPLETE' as const }] };
        },
      );
      const assessor = new ExternalEvidenceRelevanceAssessor({
        plans: new SqliteCognitionExternalEvidencePlanStore(setup.database),
        searches: setup.repository,
        sourceEvidence: setup.sourceEvidence,
        dataLifecycle: lifecycle,
        modelResolver: async () => ({
          adapter: { interpret: vi.fn(), reviewExternalEvidence: modelCall },
          profileId,
          profileGeneration: 1,
          destinationFingerprint,
          capabilityFingerprint: 'synthetic',
          timeoutMs: 25_000,
        }),
        modelProfileCurrent: () => true,
        userId: () => 'user-1',
        modelInputSourceAllowed: (sourceId) => sourceId !== deniedSource,
      });
      const assess = () =>
        assessor.assessRound({
          operationId: setup.operation.operationId,
          roundOrdinal: 1,
          signal: new AbortController().signal,
          assertCurrent: () => setup.access.assertCurrent(setup.operation, 'FETCH', Date.now()),
          assertAcceptedCutCurrent: () => undefined,
        });
      expect((await assess()).state).toBe('PENDING');
      lifecycle.grantUse({
        useKind: 'MODEL_PROCESSING',
        userId: 'user-1',
        scope: exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: profileId,
          profileGeneration: 1,
          modelRole: 'LLM',
          modelPurpose: 'JUDGMENT_REVIEW',
          destinationFingerprint,
        }),
      });
      expect((await assess()).state).toBe('PENDING');
      expect(modelCall).not.toHaveBeenCalled();
      for (const sourceId of sourceIds) {
        grants.push(
          lifecycle.grantUse({
            useKind: 'MODEL_PROCESSING',
            userId: 'user-1',
            scope: exactDataUseScope({
              source: sourceId,
              processingLocation: 'REMOTE',
              provider: profileId,
              profileGeneration: 1,
              modelRole: 'LLM',
              modelPurpose: 'EXTERNAL_EVIDENCE_RELEVANCE',
              destinationFingerprint,
            }),
          }),
        );
        if (grants.length === 1) {
          expect((await assess()).state).toBe('PENDING');
          expect(modelCall).not.toHaveBeenCalled();
        }
      }
      if (change === 'OUTSIDE_SCOPE') deniedSource = basisSource;
      if (change !== 'ALLOWED') {
        expect((await assess()).state).toBe('PENDING');
        expect(physicalCalls).toBe(0);
        expect(setup.database.all('SELECT * FROM cg_external_evidence_relation_attempts')).toEqual([]);
        return;
      }
      expect((await assess()).state).toBe('ADDRESSED');
      expect(modelCall).toHaveBeenCalledTimes(1);
      expect((await assess()).state).toBe('ADDRESSED');
      expect(modelCall).toHaveBeenCalledTimes(1);
      expect(physicalCalls).toBe(1);
      const stored = setup.database.get<{ input_permissions_json: string }>('SELECT input_permissions_json FROM cg_external_evidence_relation_attempts')!;
      expect(JSON.parse(stored.input_permissions_json)).toEqual(
        grants.map((grant) => ({ permissionId: grant.permissionId, permissionGeneration: grant.generation })),
      );
    },
  );

  it('does not stop after a readable but unrelated first-round WEB source', async () => {
    const setup = fixture();
    setup.assessRound.mockResolvedValue({ state: 'CLOSED_UNRESOLVED', reformulationReason: 'REQUIREMENT_NOT_COVERED' });
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const search = vi.fn().mockResolvedValue({
      outcome: 'SUCCEEDED',
      providerRequestId: null,
      actualCredits: 1,
      results: [{ title: 'Unrelated', url: 'https://evidence.example/unrelated', snippet: 'metadata', score: 0.9, publishedAtMs: null }],
    });
    const fetch = vi.fn().mockResolvedValue({
      outcome: 'READABLE',
      finalUrl: 'https://evidence.example/unrelated',
      mediaType: 'text/plain',
      parserId: 'text',
      parserVersion: 1,
      licensingClass: 'DECLARED_CC0',
      originalBytes: Buffer.from('A readable but unrelated article.'),
      canonicalBytes: Buffer.from('A readable but unrelated article.'),
      warnings: [],
      redirectCount: 0,
      sendFact: 'RESPONSE_RECEIVED' as const,
    });
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch },
    });
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    expect(search).toHaveBeenCalledTimes(2);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({ sendIntentCount: 2, roundCursor: 2 });
    expect(setup.assessRound).toHaveBeenCalledTimes(2);
  });

  it('settles from a legal readable source even when another result forbids retention', async () => {
    const setup = fixture();
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const search = vi.fn().mockResolvedValue({
      outcome: 'SUCCEEDED',
      providerRequestId: null,
      actualCredits: 1,
      results: [
        { title: 'Readable', url: 'https://evidence.example/allowed', snippet: 'metadata', score: 0.9, publishedAtMs: null },
        { title: 'Restricted', url: 'https://evidence.example/restricted', snippet: 'metadata', score: 0.8, publishedAtMs: null },
      ],
    });
    const fetch = vi.fn(async (input: { url: string }) =>
      input.url.endsWith('/restricted')
        ? { outcome: 'REJECTED' as const, code: 'RETENTION_PROHIBITED', sendFact: 'RESPONSE_RECEIVED' as const, transportFailure: null }
        : {
            outcome: 'READABLE' as const,
            finalUrl: input.url,
            mediaType: 'text/plain' as const,
            parserId: 'text' as const,
            parserVersion: 1,
            licensingClass: 'DECLARED_CC0' as const,
            originalBytes: Buffer.from('Independent readable public evidence.'),
            canonicalBytes: Buffer.from('Independent readable public evidence.'),
            warnings: [],
            redirectCount: 0,
            sendFact: 'RESPONSE_RECEIVED' as const,
          },
    );
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch },
    });
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    expect(search).toHaveBeenCalledTimes(1);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({ status: 'COMPLETED', terminalReason: 'READABLE_WEB_SOURCE' });
    expect(setup.settlements).toHaveLength(1);
  });

  it('does not buy a second search when all five fetch attempts are already consumed', async () => {
    const setup = fixture();
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const search = vi.fn().mockResolvedValue({
      outcome: 'SUCCEEDED',
      providerRequestId: null,
      actualCredits: 1,
      results: Array.from({ length: 5 }, (_, index) => ({
        title: `Unreadable ${index}`,
        url: `https://evidence.example/unreadable-${index}`,
        snippet: 'metadata only',
        score: 0.5,
        publishedAtMs: null,
      })),
    });
    const fetch = vi
      .fn()
      .mockResolvedValue({ outcome: 'REJECTED', code: 'MIME_SIGNATURE_REJECTED', sendFact: 'RESPONSE_RECEIVED' as const, transportFailure: null });
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch },
    });
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(search).toHaveBeenCalledTimes(1);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({ fetchCount: 5, sendIntentCount: 1 });
    expect(setup.settlements).toHaveLength(1);
  });

  it('rejects unverifiable independent quota pools at the persisted profile contract', () => {
    const setup = fixture();
    const current = setup.access.assertCurrent(setup.operation, 'SEARCH', Date.now()).profile;
    expect(
      ExternalSearchProfileSchema.safeParse({
        ...current,
        credentialSlots: [...current.credentialSlots, { ordinal: 2, credentialRef: 'other-key', quotaPoolRef: 'unverified', status: 'READY' }],
        confirmedCreditAllowance: current.confirmedCreditAllowance,
      }).success,
    ).toBe(false);
    expect(
      ExternalSearchProfileSchema.safeParse({
        ...current,
        confirmedCreditAllowance: {
          ...current.confirmedCreditAllowance!,
          pools: [...current.confirmedCreditAllowance!.pools, { quotaPoolRef: 'pool-2', remainingCredits: 1_000, resetAtMs: null }],
        },
      }).success,
    ).toBe(false);
  });

  it('runs the durable search-to-readable-WEB-source chain without treating provider snippets as Evidence', async () => {
    const setup = fixture();
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const search = vi.fn(() => {
      expect(setup.repository.listAttempts(setup.operation.operationId)).toContainEqual(
        expect.objectContaining({ requestIdentity: expect.any(String), state: 'SEND_INTENT_DURABLE' }),
      );
      return Promise.resolve({
        outcome: 'SUCCEEDED' as const,
        providerRequestId: 'synthetic-request',
        actualCredits: 1 as const,
        results: [
          {
            title: 'Synthetic public report',
            url: 'https://evidence.example/report',
            snippet: 'Provider snippet must remain metadata only.',
            score: 0.9,
            publishedAtMs: Date.now() - 1_000,
          },
        ],
      });
    });
    const fetch = vi.fn((input: { url: string }) => {
      const attempt = setup.repository.listAttempts(setup.operation.operationId).find((item) => item.attemptKind === 'FETCH');
      expect(attempt).toMatchObject({ state: 'SEND_INTENT_DURABLE' });
      return Promise.resolve({
        outcome: 'READABLE' as const,
        finalUrl: input.url,
        mediaType: 'text/plain' as const,
        parserId: 'text' as const,
        parserVersion: 1,
        licensingClass: 'DECLARED_CC0' as const,
        originalBytes: Buffer.from('Readable synthetic evidence.\n\nSecond exact paragraph.'),
        canonicalBytes: Buffer.from('Readable synthetic evidence.\n\nSecond exact paragraph.'),
        warnings: [],
        redirectCount: 0,
        sendFact: 'RESPONSE_RECEIVED' as const,
      });
    });
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch },
    });
    const claim = work.claimDue(Date.now(), 1)[0]!;
    await expect(work.executeClaim(claim, new AbortController().signal)).resolves.toBeUndefined();

    expect(search).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({
      status: 'COMPLETED',
      sendIntentCount: 1,
      fetchCount: 1,
      readableSourceCount: 1,
    });
    expect(setup.settlements).toHaveLength(1);
    const receipt = setup.sourceEvidence.web.sourcesForOperation(setup.operation.operationId)[0]!;
    const exact = setup.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [receipt.evidenceSpanId] });
    expect(exact.spans[0]?.quote).toBe('Readable synthetic evidence.');
    expect(JSON.stringify(exact)).not.toContain('Provider snippet must remain metadata only.');
    expect(JSON.stringify(setup.database.all('SELECT * FROM se_external_search_results'))).not.toContain('Provider snippet must remain metadata only.');
    expect(JSON.stringify(setup.database.all('SELECT * FROM se_external_search_attempts'))).not.toContain('synthetic-secret');
    expect(JSON.stringify(setup.database.all('SELECT * FROM se_external_search_attempts'))).not.toContain(setup.initialPlan.rounds[0]!.publicQuestion);
  });

  it('rejects a readable fetch after its accepted cut is invalidated without committing content', async () => {
    const setup = fixture();
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    let fetchCalls = 0;
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: {
        ...setup.access,
        assertAcceptedCutCurrent: () => {
          if (fetchCalls > 0) throw new Error('EXTERNAL_SEARCH_ACCEPTED_CUT_INVALIDATED');
        },
      },
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: {
        search: () =>
          Promise.resolve({
            outcome: 'SUCCEEDED' as const,
            providerRequestId: null,
            actualCredits: 1 as const,
            results: [{ title: 'Late result', url: 'https://evidence.example/late', snippet: 'Metadata only', score: 1, publishedAtMs: null }],
          }),
      },
      fetch: {
        fetch: async () => {
          fetchCalls += 1;
          return {
            outcome: 'READABLE' as const,
            finalUrl: 'https://evidence.example/late',
            mediaType: 'text/plain' as const,
            parserId: 'text' as const,
            parserVersion: 1,
            licensingClass: 'DECLARED_CC0' as const,
            originalBytes: Buffer.from('Late private content'),
            canonicalBytes: Buffer.from('Late private content'),
            warnings: [],
            redirectCount: 0,
            sendFact: 'RESPONSE_RECEIVED' as const,
          };
        },
      },
    });
    const claim = work.claimDue(Date.now(), 1)[0]!;
    const spanCount = setup.database.get('SELECT count(*) AS count FROM se_evidence_spans');
    await expect(work.executeClaim(claim, new AbortController().signal)).rejects.toThrow('EXTERNAL_SEARCH_ACCEPTED_CUT_INVALIDATED');
    expect(fetchCalls).toBe(1);
    expect(setup.repository.listAttempts(setup.operation.operationId).find((attempt) => attempt.attemptKind === 'FETCH')).toMatchObject({
      state: 'SUCCEEDED',
      actualCredits: 0,
      actualBytes: Buffer.byteLength('Late private content'),
      knownCostMicrousd: 0,
    });
    expect(setup.sourceEvidence.web.sourcesForOperation(setup.operation.operationId)).toEqual([]);
    expect(setup.database.get('SELECT count(*) AS count FROM se_evidence_spans')).toEqual(spanCount);
    expect(setup.settlements).toEqual([]);
  });

  it('uses one deterministic successor, caps search sends at two, and closes a no-result gap independently of a completed operation', async () => {
    const setup = fixture();
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const search = vi.fn(() => Promise.resolve({ outcome: 'SUCCEEDED' as const, providerRequestId: null, actualCredits: 1 as const, results: [] }));
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch: vi.fn() },
    });
    const claim = work.claimDue(Date.now(), 1)[0]!;
    await work.executeClaim(claim, new AbortController().signal);

    const operation = setup.repository.read(setup.operation.operationId);
    expect(search).toHaveBeenCalledTimes(2);
    expect(operation).toMatchObject({
      status: 'COMPLETED',
      sendIntentCount: 2,
      currentPlanGeneration: 2,
      roundCursor: 2,
      terminalReason: 'NO_READABLE_WEB_SOURCE',
    });
    expect(setup.repository.listAttempts(setup.operation.operationId)).toHaveLength(2);
    expect(setup.settlements).toHaveLength(1);
  });

  it('retains a completed first round when the successor search fails', async () => {
    const setup = fixture();
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const search = vi
      .fn()
      .mockResolvedValueOnce({ outcome: 'SUCCEEDED', providerRequestId: null, actualCredits: 1, results: [] })
      .mockResolvedValueOnce({ outcome: 'FAILED', code: 'RETRYABLE_PROVIDER_FAILURE', retryAfterMs: null });
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch: vi.fn() },
    });

    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);

    expect(search).toHaveBeenCalledTimes(2);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({
      status: 'PARTIAL',
      terminalReason: 'RETRYABLE_PROVIDER_FAILURE',
      sendIntentCount: 2,
      currentPlanGeneration: 2,
    });
    expect(setup.repository.listAttempts(setup.operation.operationId).map((attempt) => attempt.state)).toEqual(['SUCCEEDED', 'FAILED_RETRYABLE']);
  });

  it('keeps an explicit retention rejection as completed metadata-only execution', async () => {
    const setup = fixture();
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const search = vi.fn().mockResolvedValue({
      outcome: 'SUCCEEDED',
      providerRequestId: null,
      actualCredits: 1,
      results: [{ title: 'Restricted public report', url: 'https://evidence.example/restricted', snippet: 'Metadata only', score: 0.8, publishedAtMs: null }],
    });
    const fetch = vi
      .fn()
      .mockResolvedValue({ outcome: 'REJECTED', code: 'RETENTION_PROHIBITED', sendFact: 'RESPONSE_RECEIVED' as const, transportFailure: null });
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch },
    });

    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);

    expect(search).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({
      status: 'COMPLETED',
      terminalReason: 'RETENTION_NOT_ALLOWED',
    });
    expect(setup.repository.listResults(setup.operation.operationId)).toMatchObject([
      { fetchState: 'REJECTED', rejectionReason: 'RETENTION_PROHIBITED' },
      { fetchState: 'REJECTED', rejectionReason: 'RETENTION_PROHIBITED' },
    ]);
    expect(setup.sourceEvidence.web.sourcesForOperation(setup.operation.operationId)).toEqual([]);
    expect(setup.settlements).toHaveLength(0);
  });

  it('folds identical readable documents on different URLs into one provenance group before deciding whether to search again', async () => {
    const setup = fixture(2);
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const search = vi.fn().mockImplementation(() =>
      Promise.resolve({
        outcome: 'SUCCEEDED' as const,
        providerRequestId: null,
        actualCredits: 1 as const,
        results:
          search.mock.calls.length === 1
            ? [
                { title: 'Original', url: 'https://first.example/report', snippet: 'metadata', score: 0.9, publishedAtMs: null },
                { title: 'Mirror', url: 'https://mirror.example/report', snippet: 'metadata', score: 0.8, publishedAtMs: null },
              ]
            : [],
      }),
    );
    const fetch = vi.fn().mockImplementation((input: { url: string }) =>
      Promise.resolve({
        outcome: 'READABLE' as const,
        finalUrl: input.url,
        mediaType: 'text/plain' as const,
        parserId: 'text' as const,
        parserVersion: 1,
        licensingClass: 'DECLARED_CC0' as const,
        originalBytes: Buffer.from('Exact mirrored report.'),
        canonicalBytes: Buffer.from('Exact mirrored report.'),
        warnings: [],
        redirectCount: 0,
        sendFact: 'RESPONSE_RECEIVED' as const,
      }),
    );
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch },
    });

    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);

    const receipts = setup.sourceEvidence.web.sourcesForOperation(setup.operation.operationId);
    const groups = setup.sourceEvidence.evidenceProvenance(receipts.map((receipt) => receipt.evidenceSpanId)).items;
    expect(receipts).toHaveLength(2);
    expect(new Set(groups.map((item) => item.provenanceGroupKey)).size).toBe(1);
    expect(new Set(groups.map((item) => item.decisionEpisodeKey)).size).toBe(1);
    expect(search).toHaveBeenCalledTimes(2);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({ status: 'COMPLETED', roundCursor: 2 });
  });

  it('keeps a rate-limited send queued on the same slot until Retry-After instead of failing or switching credentials', async () => {
    const setup = fixture();
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const search = vi.fn().mockResolvedValue({ outcome: 'FAILED', code: 'RATE_LIMITED', retryAfterMs: 60_000 });
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch: vi.fn() },
    });
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({
      status: 'QUEUED',
      terminalReason: null,
      sendIntentCount: 1,
      credentialSlotOrdinal: 1,
    });
    expect(work.claimDue(Date.now(), 1)).toEqual([]);
    expect(search).toHaveBeenCalledTimes(1);
    expect(setup.repository.listAttempts(setup.operation.operationId)).toMatchObject([
      { state: 'FAILED_TERMINAL', errorCode: 'RATE_LIMITED', actualCredits: null },
    ]);
    expect(setup.settlements).toEqual([]);
  });

  it('keeps metadata-only authorization from fetching or creating WEB Evidence', async () => {
    const setup = fixture(1, true);
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const search = vi.fn(() =>
      Promise.resolve({
        outcome: 'SUCCEEDED' as const,
        providerRequestId: null,
        actualCredits: 1 as const,
        results: [{ title: 'Metadata only', url: 'https://evidence.example/report', snippet: 'Never Evidence', score: 0.5, publishedAtMs: null }],
      }),
    );
    const fetch = vi.fn(() => Promise.reject(new Error('metadata-only fetch must not run')));
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch },
    });
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);

    expect(search).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({ status: 'COMPLETED', terminalReason: 'RETENTION_NOT_ALLOWED' });
    expect(setup.repository.listResults(setup.operation.operationId)).toEqual([
      expect.objectContaining({ fetchState: 'REJECTED', rejectionReason: 'RETENTION_NOT_ALLOWED' }),
    ]);
    expect(setup.sourceEvidence.web.sourcesForOperation(setup.operation.operationId)).toEqual([]);
    expect(setup.settlements).toHaveLength(0);
  });

  it('treats an uncertain transport outcome as SENT_UNKNOWN and never retries it', async () => {
    const setup = fixture();
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const search = vi.fn(() => Promise.reject(new Error('socket dropped after write')));
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch: vi.fn(() => Promise.reject(new Error('must not fetch'))) },
    });
    const claim = work.claimDue(Date.now(), 1)[0]!;
    await expect(work.executeClaim(claim, new AbortController().signal)).rejects.toThrow('EXTERNAL_SEARCH_OUTCOME_UNKNOWN');
    work.failClaim(claim, { errorCode: 'EXTERNAL_SEARCH_OUTCOME_UNKNOWN' });
    expect(search).toHaveBeenCalledTimes(1);
    expect(setup.repository.listAttempts(setup.operation.operationId)).toEqual([
      expect.objectContaining({ state: 'SENT_UNKNOWN', errorCode: 'EXTERNAL_SEARCH_OUTCOME_UNKNOWN' }),
    ]);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({ status: 'RECONCILING', sendIntentCount: 1 });
    expect(work.claimDue(Date.now(), 1)).toEqual([]);
  });

  it('never rotates a key after quota exhaustion while independent pools cannot be verified', async () => {
    const setup = fixture(1, false, true);
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-first-secret');
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-2', 'synthetic-second-secret');
    let sent = 0;
    const search = vi.fn((input: { credential: string }) =>
      Promise.resolve(
        input.credential === 'synthetic-first-secret' && sent++ === 0
          ? { outcome: 'FAILED' as const, code: 'QUOTA_POOL_EXHAUSTED' as const, retryAfterMs: null }
          : { outcome: 'SUCCEEDED' as const, providerRequestId: null, actualCredits: 1 as const, results: [] },
      ),
    );
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch: vi.fn(() => Promise.reject(new Error('no result to fetch'))) },
    });
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    expect(search.mock.calls.map(([input]) => input.credential)).toEqual(['synthetic-first-secret']);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({
      status: 'QUEUED',
      waitReason: 'ALL_QUOTA_POOLS_EXHAUSTED',
      sendIntentCount: 1,
      credentialSlotOrdinal: 1,
    });
    expect(work.claimDue(Date.now(), 1)).toEqual([]);
    expect(setup.database.all('SELECT quota_pool_ref, reserved_credits, consumed_credits FROM se_external_search_pool_usage ORDER BY quota_pool_ref')).toEqual([
      { quota_pool_ref: 'default', reserved_credits: 0, consumed_credits: 1 },
    ]);
    expect(setup.database.get('SELECT total_day_consumed, total_day_reserved FROM se_external_search_budget_buckets')).toEqual({
      total_day_consumed: 1,
      total_day_reserved: 0,
    });
    const profile = setup.access.assertCurrent(setup.operation, 'SEARCH', Date.now()).profile;
    const observedAtMs = Date.now();
    const refreshed = {
      ...profile,
      confirmedCreditAllowance: {
        observedAtMs,
        contractDigest: digest('e'),
        pools: [{ quotaPoolRef: 'default' as const, remainingCredits: 1_000, resetAtMs: null }],
      },
    };
    setup.repository.recordAllowance('user-1', profile, refreshed.confirmedCreditAllowance);
    expect(setup.repository.resumeQuotaWait('user-1', refreshed, observedAtMs)).toBe(1);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({ status: 'QUEUED', waitReason: null, sendIntentCount: 1 });
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    expect(search.mock.calls.map(([input]) => input.credential)).toEqual(['synthetic-first-secret', 'synthetic-first-secret']);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({ status: 'PARTIAL', sendIntentCount: 2 });
    expect(setup.database.get('SELECT total_day_consumed, total_day_reserved FROM se_external_search_budget_buckets')).toEqual({
      total_day_consumed: 2,
      total_day_reserved: 0,
    });
  });

  it('switches only after confirmed quota exhaustion to a declared independent pool in the same operation', async () => {
    const setup = fixture(1, false, true, true);
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-first-secret');
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-2', 'synthetic-second-secret');
    const search = vi.fn((input: { credential: string }) =>
      Promise.resolve(
        input.credential === 'synthetic-first-secret'
          ? { outcome: 'FAILED' as const, code: 'QUOTA_POOL_EXHAUSTED' as const, retryAfterMs: null }
          : { outcome: 'SUCCEEDED' as const, providerRequestId: null, actualCredits: 1 as const, results: [] },
      ),
    );
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch: vi.fn(() => Promise.reject(new Error('no result to fetch'))) },
    });
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    expect(search.mock.calls.map(([input]) => input.credential)).toEqual(['synthetic-first-secret', 'synthetic-second-secret']);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({
      status: 'PARTIAL',
      credentialSlotOrdinal: 2,
      quotaPoolRef: 'pool-2',
      sendIntentCount: 2,
    });
    expect(setup.database.all('SELECT quota_pool_ref, reserved_credits, consumed_credits FROM se_external_search_pool_usage ORDER BY quota_pool_ref')).toEqual([
      { quota_pool_ref: 'default', reserved_credits: 0, consumed_credits: 1 },
      { quota_pool_ref: 'pool-2', reserved_credits: 0, consumed_credits: 1 },
    ]);
    expect(setup.database.get('SELECT total_day_consumed, total_day_reserved FROM se_external_search_budget_buckets')).toEqual({
      total_day_consumed: 2,
      total_day_reserved: 0,
    });
  });

  it('does not rotate to another credential after a PAYG billing limit', async () => {
    const setup = fixture(1, false, true);
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-first-secret');
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-2', 'synthetic-second-secret');
    const search = vi.fn().mockResolvedValue({ outcome: 'FAILED', code: 'BILLING_LIMIT_REACHED', retryAfterMs: null });
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch: vi.fn() },
    });
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    expect(search).toHaveBeenCalledTimes(1);
    expect(setup.repository.read(setup.operation.operationId)).toMatchObject({
      status: 'FAILED',
      terminalReason: 'BILLING_LIMIT_REACHED',
      credentialSlotOrdinal: 1,
    });
    expect(setup.repository.listAttempts(setup.operation.operationId)).toMatchObject([{ responseStatus: 433, actualCredits: null }]);
  });
});

describe('external search transport facts through the actual durable runner', () => {
  it.each((['SEARCH', 'FETCH'] as const).flatMap((kind) => (['NOT_SENT', 'UNKNOWN', 'RESPONSE_RECEIVED'] as const).map((sendFact) => ({ kind, sendFact }))))(
    'settles $kind $sendFact once through execute/failClaim without replay',
    async ({ kind, sendFact }) => {
      const setup = fixture();
      const credentials = new InMemorySecureCredentialStore();
      await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
      const error = new PublicWebPolicyError('SYNTHETIC_TRANSPORT_FAILURE');
      const search = vi.fn(async () =>
        kind === 'SEARCH'
          ? { outcome: 'TRANSPORT_FAILED' as const, sendFact, error }
          : {
              outcome: 'SUCCEEDED' as const,
              providerRequestId: null,
              actualCredits: 1 as const,
              results: [{ title: 'Public result', url: 'https://evidence.example/page', snippet: '', score: null, publishedAtMs: null }],
            },
      );
      const fetch = vi.fn(async () => ({ outcome: 'FAILED' as const, code: error.code, sendFact, transportFailure: { error } }));
      const work = new ExternalEvidenceSearchWork({
        repository: setup.repository,
        access: setup.access,
        sourceEvidence: setup.sourceEvidence,
        credentials,
        search: { search },
        fetch: { fetch },
      });
      const runner = realRunner(work);
      try {
        expect(await runner.runDueNow({ lanes: ['MAINTENANCE'] })).toBe(1);
        const attempt = setup.repository.listAttempts(setup.operation.operationId).find((attempt) => attempt.attemptKind === kind)!;
        expect(attempt.state).toBe(sendFact === 'NOT_SENT' ? 'CANCELLED_BEFORE_SEND' : 'SENT_UNKNOWN');
        expect(attempt.intentAtMs).not.toBeNull();
        expect(attempt.sentAtMs === null).toBe(sendFact !== 'RESPONSE_RECEIVED');
        expect(attempt.actualCredits).toBeNull();
        expect(attempt.actualBytes).toBeNull();
        expect(attempt.knownCostMicrousd).toBeNull();
        if (sendFact !== 'NOT_SENT') expect(attempt.errorCode).toBe(error.code);
        expect(setup.repository.read(setup.operation.operationId)).toMatchObject({
          status: sendFact === 'NOT_SENT' ? 'FAILED' : 'RECONCILING',
          terminalReason: error.code,
          sendIntentCount: 1,
          fetchCount: kind === 'FETCH' ? 1 : 0,
        });
        expect(
          setup.database.get('SELECT total_day_consumed,fetch_day_consumed,total_day_reserved,fetch_day_reserved FROM se_external_search_budget_buckets'),
        ).toEqual({
          total_day_consumed: kind === 'FETCH' || sendFact !== 'NOT_SENT' ? 1 : 0,
          fetch_day_consumed: kind === 'FETCH' && sendFact !== 'NOT_SENT' ? 1 : 0,
          total_day_reserved: 0,
          fetch_day_reserved: 0,
        });
        expect(await runner.runDueNow({ lanes: ['MAINTENANCE'] })).toBe(0);
        expect(search).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledTimes(kind === 'FETCH' ? 1 : 0);
        expect(setup.sourceEvidence.web.sourcesForOperation(setup.operation.operationId)).toEqual([]);
      } finally {
        await runner.stop();
      }
    },
  );

  it('keeps a valid HTTP result on the actual adapter/transport path and cancels its durable FETCH without network bytes', async () => {
    const setup = fixture();
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const requests = vi.fn(async () => ({
      outcome: 'RESPONSE' as const,
      response: {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ results: [{ title: 'HTTP result', url: 'http://example.com/page', content: '' }] })),
        url: 'https://api.tavily.com/search',
        peerAddress: '1.1.1.1',
      },
    }));
    const resolve = vi.fn(async () => [{ address: '93.184.216.34', family: 4 as const }]);
    const route = vi.fn(async () => ({ kind: 'DIRECT' as const }));
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: new TavilySearchAdapter({ request: requests }),
      fetch: new GuardedPublicWebFetchAdapter(new NodePublicWebTransport(resolve, route), null),
    });
    const runner = realRunner(work);
    try {
      expect(await runner.runDueNow({ lanes: ['MAINTENANCE'] })).toBe(1);
      const attempt = setup.repository.listAttempts(setup.operation.operationId).find((attempt) => attempt.attemptKind === 'FETCH')!;
      expect(attempt).toMatchObject({ state: 'CANCELLED_BEFORE_SEND', sentAtMs: null, acceptedInputCut: null });
      expect(attempt.intentAtMs).not.toBeNull();
      expect(attempt.inputSnapshot).toMatchObject({ url: 'http://example.com/page' });
      expect(setup.repository.read(setup.operation.operationId)).toMatchObject({
        status: 'FAILED',
        terminalReason: 'PUBLIC_WEB_URL_REJECTED',
        sendIntentCount: 1,
        fetchCount: 1,
      });
      expect(setup.database.get('SELECT total_day_consumed,fetch_day_consumed FROM se_external_search_budget_buckets')).toEqual({
        total_day_consumed: 1,
        fetch_day_consumed: 0,
      });
      expect(resolve).not.toHaveBeenCalled();
      expect(route).not.toHaveBeenCalled();
      expect(requests).toHaveBeenCalledTimes(1);
      expect(await runner.runDueNow({ lanes: ['MAINTENANCE'] })).toBe(0);
    } finally {
      await runner.stop();
    }
  });

  it('records the stable owner error code for an untyped rejection through the real runner', async () => {
    const setup = fixture();
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    const work = new ExternalEvidenceSearchWork({
      repository: setup.repository,
      access: setup.access,
      sourceEvidence: setup.sourceEvidence,
      credentials,
      search: {
        search: async () => {
          throw null;
        },
      },
      fetch: {
        fetch: async () => {
          throw new Error('unexpected fetch');
        },
      },
    });
    const runner = realRunner(work);
    try {
      await runner.runDueNow({ lanes: ['MAINTENANCE'] });
      expect(setup.repository.listAttempts(setup.operation.operationId)[0]).toMatchObject({
        state: 'SENT_UNKNOWN',
        errorCode: 'EXTERNAL_SEARCH_OUTCOME_UNKNOWN',
      });
    } finally {
      await runner.stop();
    }
  });
});
