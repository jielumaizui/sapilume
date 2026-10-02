import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { type CognitionModelCallOptions, CognitionModelPermanentFailure } from '../cognition/cognition-model-port.js';
import { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { type DataEligibilityPort, exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { CognitionModelProfile } from '../user-control/user-control-contract.js';
import {
  type EvidenceQaQualificationReceipt,
  type EvidenceQaQualificationRepository,
  executableEvidenceAnswerRetrievalModes,
} from './evidence-answer-contract.js';
import type { EvidenceAnswerModelPort } from './evidence-answer-model-port.js';
import { EvidenceAnswerStage } from './evidence-answer-stage.js';

const profile: CognitionModelProfile = {
  profileId: 'llm-1',
  role: 'LLM',
  adapterKind: 'OPENAI_COMPATIBLE',
  endpointUrl: 'https://models.example.test/v1/chat/completions',
  modelId: 'model-2026-08-01',
  destination: {
    scheme: 'https',
    host: 'models.example.test',
    port: 443,
    basePath: '/v1/chat/completions',
    tls: 'required',
    proxy: 'none',
    redirect: 'deny',
    transport: 'https-fetch/1',
  },
  credentialRef: null,
  credentialFingerprint: null,
  limits: { kind: 'LLM', inputBudgetTokens: 8_000, outputBudgetTokens: 1_000, timeoutMs: 30_000 },
  capabilityFingerprint: `sha256:${'a'.repeat(64)}`,
  state: 'active',
  generation: 2,
  createdAtMs: 1,
  updatedAtMs: 2,
};

const rerankerProfile: CognitionModelProfile = {
  ...profile,
  profileId: 'reranker-1',
  role: 'RERANKER',
  endpointUrl: 'https://models.example.test/v1/rerank',
  modelId: 'reranker-2026-08-01',
  destination: { ...profile.destination, basePath: '/v1/rerank' },
  limits: { kind: 'RERANKER', candidateLimit: 100, timeoutMs: 30_000 },
  capabilityFingerprint: `sha256:${'d'.repeat(64)}`,
};

const vectorBinding = {
  generationId: 'vector-generation-1',
  profileId: 'embedding-1',
  profileGeneration: 1,
  modelId: 'embedding-2026-08-01',
  dimension: 2,
  destinationFingerprint: `sha256:${'e'.repeat(64)}`,
  capabilityFingerprint: `sha256:${'f'.repeat(64)}`,
} as const;

const trace = {
  evaluatedAtMs: 10,
  cognitionWatermark: '4',
  contextWatermark: 3,
  eligibilityDigest: 'b'.repeat(64),
  deletionGeneration: 2,
  eligibleCount: 1,
  rejectionCounts: { DELIVERY_DENIED: 0, INFLUENCE_NOT_RETRIEVAL: 0, NOT_YET_EFFECTIVE: 0, TEMPORALLY_EXPIRED: 0 },
  lexicalCandidateCount: 1,
  lexicalState: 'USED' as const,
  vectorCandidateCount: 0,
  vectorState: 'DISABLED_INDEX' as const,
  vectorReceipt: null,
  relationCandidateCount: 0,
  relationState: 'NOT_USED_NO_MATCHES' as const,
  rerankCandidateCount: 0,
  rerankState: 'DISABLED_PROFILE' as const,
  rerankReceipt: null,
};

const candidates = [
  {
    revision: {
      cognitionId: 'cognition-1',
      revisionId: 'revision-1',
      statement: 'The orchard has three trees.',
      type: 'WorldClaim' as const,
      applicability: {
        summary: 'global',
        activities: [],
        objects: [],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
      },
      allowedInfluence: ['RETRIEVAL' as const],
      temporalValidity: { kind: 'STANDING' as const },
      uncertainty: 0,
      assertion: 'SOURCE_ASSERTED_UNVERIFIED' as const,
      provenanceHealth: 'HEALTHY' as const,
      conflictNotice: null,
      revisionCreatedAtMs: 1,
      sourceIds: ['source-1'],
      evidenceRefs: [{ evidenceSpanId: 'span-1', sourceRevisionId: 'source-revision-1', linkRole: 'BASIS' as const, ordinal: 0 }],
    },
    evidenceSpans: [
      {
        evidenceSpanId: 'span-1',
        sourceRevisionId: 'source-revision-1',
        sourceId: 'source-1',
        revisionSeq: 1,
        fragmentOrdinal: 0,
        role: 'DOCUMENT' as const,
        linkRole: 'BASIS' as const,
        linkOrdinal: 0,
        startUtf8Byte: 0,
        endUtf8Byte: 28,
        quoteSha256: 'c'.repeat(64),
        lineStart: 1,
        lineEnd: 1,
      },
    ],
    evidenceContents: [
      {
        evidenceSpanId: 'span-1',
        quoteSha256: 'c'.repeat(64),
        quote: 'The orchard has three trees.',
      },
    ],
  },
];
const callSignal = new AbortController().signal;

class MemoryQualificationRepository implements EvidenceQaQualificationRepository {
  receipts: EvidenceQaQualificationReceipt[] = [];
  save(receipts: readonly EvidenceQaQualificationReceipt[]): void {
    this.receipts.push(...receipts);
  }
  latest(bindingDigest: string, retrievalMode: string): EvidenceQaQualificationReceipt | null {
    return [...this.receipts].reverse().find((receipt) => receipt.bindingDigest === bindingDigest && receipt.retrievalMode === retrievalMode) ?? null;
  }
}

function model(answer: EvidenceAnswerModelPort['answer']): EvidenceAnswerModelPort {
  return { answer };
}

function stage(
  input: {
    repository?: MemoryQualificationRepository;
    granted?: boolean | (() => boolean);
    nowMs?: () => number;
    adapter?: EvidenceAnswerModelPort;
    activeProfile?: CognitionModelProfile;
    profiles?: () => readonly CognitionModelProfile[];
    credentials?: SecureCredentialStore;
    vectorBinding?: () => {
      readonly generationId: string;
      readonly profileId: string;
      readonly profileGeneration: number;
      readonly modelId: string;
      readonly dimension: number;
      readonly destinationFingerprint: string;
      readonly capabilityFingerprint: string;
    } | null;
    policyPayloadDigest?: () => string;
    lifecycle?: DataEligibilityPort;
  } = {},
) {
  const repository = input.repository ?? new MemoryQualificationRepository();
  const activeProfile = input.activeProfile ?? profile;
  const adapter =
    input.adapter ??
    model(async (request) => {
      const alias = request.evidence[0]!.alias;
      if (request.question.includes('not stated')) {
        return {
          output: { kind: 'ABSTAIN', reasonCode: 'INSUFFICIENT_EVIDENCE' },
          providerModel: activeProfile.modelId,
          providerFingerprint: 'artifact-a',
        };
      }
      return {
        output: { kind: 'ANSWER', claims: [{ text: request.evidence[0]!.quote, citations: [alias] }] },
        providerModel: activeProfile.modelId,
        providerFingerprint: 'artifact-a',
      };
    });
  const granted = input.granted ?? true;
  return {
    repository,
    value: new EvidenceAnswerStage({
      repository,
      profiles: input.profiles ?? (() => [activeProfile]),
      userId: () => 'user-1',
      dataLifecycle: input.lifecycle ?? {
        checkEligibility: () =>
          (typeof granted === 'function' ? granted() : granted)
            ? {
                eligible: true as const,
                generation: 3,
                matchedGrants: [
                  {
                    permissionId: 'grant-1',
                    useKind: 'MODEL_PROCESSING' as const,
                    userId: 'user-1',
                    scope: {} as never,
                    state: 'granted' as const,
                    generation: 3,
                    retentionPolicy: 'KEEP_UNTIL_USER_DELETES' as const,
                    createdAtMs: 1,
                    updatedAtMs: 1,
                  },
                ],
              }
            : { eligible: false as const, generation: 0, matchedGrants: [] },
      },
      credentials: input.credentials ?? {
        create: vi.fn(),
        read: vi.fn(async () => null),
        delete: vi.fn(),
      },
      credentialService: 'test',
      adapterFactory: () => adapter,
      vectorBinding: input.vectorBinding ?? (() => null),
      policyPayloadDigest: input.policyPayloadDigest ?? (() => 'baseline-policy'),
      modelCallFacts: { modelCallSent: vi.fn(), modelCallSettled: vi.fn() },
      modelCallRetentionDays: () => 30,
      nowMs: input.nowMs ?? (() => 1_000),
      deadlineNowMs: () => 0,
    }),
  };
}

describe('EvidenceAnswerStage qualification and answer boundary', () => {
  it('requires all actual Source grants, keeps their references local, and fences a revoked physical send', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-qa-source-cut-'));
    const database = openDatabase(join(directory, 'sapilume.db'), 1000);
    try {
      runMigrations(database, defaultMigrationsDir);
      database.run("INSERT INTO uc_users VALUES ('user-1','en','done',1,1)");
      const lifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, new ReadModelStore(database)));
      const grant = (source: string) =>
        lifecycle.grantUse({
          useKind: 'MODEL_PROCESSING',
          userId: 'user-1',
          scope: exactDataUseScope({
            processingLocation: 'REMOTE',
            provider: profile.profileId,
            profileGeneration: profile.generation,
            modelRole: 'LLM',
            modelPurpose: 'EVIDENCE_ANSWER',
            destinationFingerprint: modelDestinationFingerprint(profile.destination),
            source,
          }),
        });
      const evidenceGrant = grant('source-1');
      const answer = vi.fn(async (request: Parameters<EvidenceAnswerModelPort['answer']>[0], _options: CognitionModelCallOptions) => ({
        output: request.question.includes('not stated')
          ? { kind: 'ABSTAIN' as const, reasonCode: 'INSUFFICIENT_EVIDENCE' as const }
          : {
              kind: 'ANSWER' as const,
              claims: [{ text: request.evidence[0]!.quote, citations: [request.evidence[0]!.alias] }],
            },
        providerModel: profile.modelId,
        providerFingerprint: 'artifact-a',
      }));
      const { value } = stage({ lifecycle, adapter: model(answer) });
      await value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: callSignal });
      answer.mockClear();
      const request = {
        question: 'How many trees?',
        sourceIds: ['query-source'],
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5000,
        signal: callSignal,
        recheck: async () => true,
      };
      expect(await value.answer(request)).toEqual({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'PERMISSION_REQUIRED' });
      expect(answer).not.toHaveBeenCalled();
      const queryGrant = grant('query-source');
      const result = await value.answer(request);
      expect(result.kind).toBe('ANSWER');
      expect(value.isCurrent(result)).toBe(true);
      if (result.kind === 'EVIDENCE_LIST_ONLY') throw new Error('QA result required');
      expect(result.inputPermissions).toHaveLength(2);
      expect(JSON.stringify(answer.mock.calls[0]![0])).not.toContain('source-1');
      expect(JSON.stringify(answer.mock.calls[0]![0])).not.toContain('query-source');
      lifecycle.revokeGrant(queryGrant.permissionId);
      expect(value.isCurrent(result)).toBe(false);
      grant('query-source');
      const sent = vi.fn();
      answer.mockImplementationOnce(async (payload, options) => {
        lifecycle.revokeGrant(evidenceGrant.permissionId);
        await options.attempt!.beforeSend();
        sent();
        return {
          output: { kind: 'ANSWER', claims: [{ text: payload.evidence[0]!.quote, citations: [payload.evidence[0]!.alias] }] },
          providerModel: profile.modelId,
          providerFingerprint: 'artifact-a',
        };
      });
      expect(await value.answer(request)).toEqual({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'MODEL_FAILURE' });
      expect(sent).not.toHaveBeenCalled();
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('uses one caller cancellation identity for the full qualification matrix and live answer', async () => {
    const signal = new AbortController().signal;
    let deadlineClockMs = 10_000;
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => {
      deadlineClockMs += 100;
      return deadlineClockMs;
    });
    const answer = vi.fn(async (request: Parameters<EvidenceAnswerModelPort['answer']>[0], _options: CognitionModelCallOptions) => ({
      output: request.question.includes('not stated')
        ? { kind: 'ABSTAIN' as const, reasonCode: 'INSUFFICIENT_EVIDENCE' as const }
        : {
            kind: 'ANSWER' as const,
            claims: [{ text: request.evidence[0]!.quote, citations: [request.evidence[0]!.alias] }],
          },
      providerModel: profile.modelId,
      providerFingerprint: 'artifact-a',
    }));
    try {
      const { value } = stage({ adapter: model(answer) });

      await value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal });
      await value.answer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        recheck: async () => true,
        signal,
      });

      expect(answer).toHaveBeenCalled();
      for (const call of answer.mock.calls) expect(call[1]?.signal).toBe(signal);
      const qualificationDeadlines = answer.mock.calls.slice(0, -1).map((call) => call[1]?.deadlineMs);
      expect(new Set(qualificationDeadlines).size).toBe(1);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('is evidence-list-only before qualification and never calls the model', async () => {
    const answer = vi.fn();
    const { value } = stage({ adapter: model(answer) });
    await expect(
      value.answer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck: async () => true,
      }),
    ).resolves.toMatchObject({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUALIFICATION_REQUIRED' });
    expect(answer).not.toHaveBeenCalled();
  });

  it('qualifies every currently executable retrieval mode, then maps opaque citations locally', async () => {
    const { value, repository } = stage();
    await value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: callSignal });
    expect(repository.receipts.map(({ retrievalMode }) => retrievalMode)).toEqual(['L0V0N0R0', 'L1V0N0R0', 'L1V0N1R0']);
    const result = await value.answer({
      question: 'How many trees?',
      retrievalTrace: trace,
      candidates,
      deadlineMs: 5_000,
      signal: callSignal,
      recheck: async () => true,
    });
    expect(result).toEqual(
      expect.objectContaining({
        kind: 'ANSWER',
        claims: [{ text: 'The orchard has three trees.', evidenceSpanIds: ['span-1'] }],
      }),
    );
  });

  it('binds qualification to the effective Context payload and reuses it for the same payload', async () => {
    let payloadDigest = 'baseline-policy';
    const { value } = stage({ policyPayloadDigest: () => payloadDigest });
    await value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: callSignal });
    expect(value.status().state).toBe('QUALIFIED');
    payloadDigest = 'approved-policy';
    expect(value.status().state).toBe('UNQUALIFIED');
    payloadDigest = 'baseline-policy';
    expect(value.status().state).toBe('QUALIFIED');
  });

  it('qualifies the complete finite L0/L1 vector, relation and reranker mode denominator exactly once', async () => {
    const { value, repository } = stage({
      profiles: () => [profile, rerankerProfile],
      vectorBinding: () => vectorBinding,
    });
    const expectedModes = executableEvidenceAnswerRetrievalModes({ vectorAvailable: true, rerankerAvailable: true });

    await value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: callSignal });

    expect(expectedModes).toEqual([
      'L0V0N0R0',
      'L0V0N0R1',
      'L0V1N0R0',
      'L0V1N0R1',
      'L0V1N1R0',
      'L0V1N1R1',
      'L1V0N0R0',
      'L1V0N0R1',
      'L1V0N1R0',
      'L1V0N1R1',
      'L1V1N0R0',
      'L1V1N0R1',
      'L1V1N1R0',
      'L1V1N1R1',
    ]);
    expect(repository.receipts.map(({ retrievalMode }) => retrievalMode)).toEqual(expectedModes);
    expect(new Set(repository.receipts.map(({ retrievalMode }) => retrievalMode)).size).toBe(expectedModes.length);
    expect(value.status()).toMatchObject({ state: 'QUALIFIED', qualifiedModes: expectedModes.length, executableModes: expectedModes.length });
  });

  it('stops the bounded qualification matrix before the next egress when its binding drifts', async () => {
    let currentProfile = profile;
    const answer = vi.fn(async (request: Parameters<EvidenceAnswerModelPort['answer']>[0]) => {
      currentProfile = { ...profile, generation: profile.generation + 1 };
      return {
        output: {
          kind: 'ANSWER' as const,
          claims: [{ text: request.evidence[0]!.quote, citations: [request.evidence[0]!.alias] }],
        },
        providerModel: profile.modelId,
        providerFingerprint: 'artifact-a',
      };
    });

    await expect(
      stage({
        adapter: model(answer),
        profiles: () => [currentProfile],
      }).value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: callSignal }),
    ).rejects.toMatchObject({ code: 'MODEL_PROFILE_SNAPSHOT_STALE' });
    expect(answer).toHaveBeenCalledOnce();
  });

  it('keeps qualification separate from the exact real-content DataUse grant', async () => {
    const repository = new MemoryQualificationRepository();
    await stage({ repository }).value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: callSignal });
    const answer = vi.fn();
    const { value } = stage({ repository, granted: false, adapter: model(answer) });
    await expect(
      value.answer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck: async () => true,
      }),
    ).resolves.toMatchObject({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'PERMISSION_REQUIRED' });
    expect(answer).not.toHaveBeenCalled();
  });

  it('drops a late model result when the owner recheck is stale', async () => {
    const answer = vi.fn(async (request: Parameters<EvidenceAnswerModelPort['answer']>[0]) => ({
      output: request.question.includes('not stated')
        ? { kind: 'ABSTAIN' as const, reasonCode: 'INSUFFICIENT_EVIDENCE' as const }
        : {
            kind: 'ANSWER' as const,
            claims: [{ text: request.evidence[0]!.quote, citations: [request.evidence[0]!.alias] }],
          },
      providerModel: profile.modelId,
      providerFingerprint: 'artifact-a',
    }));
    const { value } = stage({ adapter: model(answer) });
    await value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: callSignal });
    answer.mockClear();
    const recheck = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(
      value.answer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck,
      }),
    ).resolves.toMatchObject({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' });
    expect(answer).toHaveBeenCalledOnce();
    expect(recheck).toHaveBeenCalledTimes(3);
  });

  it('drops a late result after exact permission revocation', async () => {
    const repository = new MemoryQualificationRepository();
    await stage({ repository }).value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: callSignal });
    let granted = true;
    const adapter = model(async (request) => {
      granted = false;
      return {
        output: {
          kind: 'ANSWER',
          claims: [{ text: request.evidence[0]!.quote, citations: [request.evidence[0]!.alias] }],
        },
        providerModel: profile.modelId,
        providerFingerprint: 'artifact-a',
      };
    });
    await expect(
      stage({ repository, granted: () => granted, adapter }).value.answer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck: async () => true,
      }),
    ).resolves.toMatchObject({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' });
  });

  it('rechecks exact permission after asynchronous credential resolution and before egress', async () => {
    const securedProfile = {
      ...profile,
      credentialRef: 'credential-1',
      credentialFingerprint: `sha256:${'d'.repeat(64)}`,
    };
    const repository = new MemoryQualificationRepository();
    const availableCredentials: SecureCredentialStore = {
      create: vi.fn(),
      delete: vi.fn(),
      read: vi.fn(async () => 'secret'),
    };
    await stage({ repository, activeProfile: securedProfile, credentials: availableCredentials }).value.qualify({
      modelIdentityKind: 'IMMUTABLE_REVISION',
      signal: callSignal,
    });
    let granted = true;
    const answer = vi.fn(async (request: Parameters<EvidenceAnswerModelPort['answer']>[0]) => ({
      output: {
        kind: 'ANSWER' as const,
        claims: [{ text: request.evidence[0]!.quote, citations: [request.evidence[0]!.alias] }],
      },
      providerModel: securedProfile.modelId,
      providerFingerprint: 'artifact-a',
    }));
    const credentials: SecureCredentialStore = {
      create: vi.fn(),
      delete: vi.fn(),
      read: vi.fn(async () => {
        granted = false;
        return 'secret';
      }),
    };

    await expect(
      stage({
        repository,
        activeProfile: securedProfile,
        credentials,
        granted: () => granted,
        adapter: model(answer),
      }).value.answer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck: async () => true,
      }),
    ).resolves.toMatchObject({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' });
    expect(answer).not.toHaveBeenCalled();
  });

  it('rechecks the executed retrieval binding after credential resolution and before egress', async () => {
    const securedProfile = {
      ...profile,
      credentialRef: 'credential-1',
      credentialFingerprint: `sha256:${'d'.repeat(64)}`,
    };
    let vector = {
      generationId: 'vector-generation-1',
      profileId: 'embedding-1',
      profileGeneration: 1,
      modelId: 'embedding-model-1',
      dimension: 3,
      destinationFingerprint: `sha256:${'e'.repeat(64)}`,
      capabilityFingerprint: `sha256:${'f'.repeat(64)}`,
    };
    const vectorBinding = () => vector;
    const repository = new MemoryQualificationRepository();
    await stage({
      repository,
      activeProfile: securedProfile,
      vectorBinding,
      credentials: { create: vi.fn(), delete: vi.fn(), read: vi.fn(async () => 'secret') },
    }).value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: callSignal });
    const answer = vi.fn();
    const vectorTrace = {
      ...trace,
      vectorCandidateCount: 1,
      vectorState: 'USED' as const,
      vectorReceipt: {
        ...vector,
        indexPermissionId: 'vector-index-grant',
        indexPermissionGeneration: 1,
        queryPermissionId: 'vector-query-grant',
        queryPermissionGeneration: 1,
      },
    };
    const credentials: SecureCredentialStore = {
      create: vi.fn(),
      delete: vi.fn(),
      read: vi.fn(async () => {
        vector = { ...vector, generationId: 'vector-generation-2' };
        return 'secret';
      }),
    };

    await expect(
      stage({
        repository,
        activeProfile: securedProfile,
        vectorBinding,
        credentials,
        adapter: model(answer),
      }).value.answer({
        question: 'How many trees?',
        retrievalTrace: vectorTrace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck: async () => true,
      }),
    ).resolves.toMatchObject({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' });
    expect(answer).not.toHaveBeenCalled();
  });

  it('degrades a secure credential read failure without hiding an owner defect', async () => {
    const securedProfile = {
      ...profile,
      credentialRef: 'credential-1',
      credentialFingerprint: `sha256:${'d'.repeat(64)}`,
    };
    const repository = new MemoryQualificationRepository();
    await stage({
      repository,
      activeProfile: securedProfile,
      credentials: { create: vi.fn(), delete: vi.fn(), read: vi.fn(async () => 'secret') },
    }).value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: callSignal });
    const keychainFailure = new Error('keychain unavailable');

    await expect(
      stage({
        repository,
        activeProfile: securedProfile,
        credentials: {
          create: vi.fn(),
          delete: vi.fn(),
          read: vi.fn(async () => {
            throw keychainFailure;
          }),
        },
      }).value.answer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck: async () => true,
      }),
    ).resolves.toMatchObject({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'MODEL_FAILURE' });
  });

  it('rejects provider artifact drift from the qualification binding', async () => {
    const repository = new MemoryQualificationRepository();
    await stage({ repository }).value.qualify({ modelIdentityKind: 'MUTABLE_ALIAS', signal: callSignal });
    const drifted = model(async (request) => ({
      output: {
        kind: 'ANSWER',
        claims: [{ text: request.evidence[0]!.quote, citations: [request.evidence[0]!.alias] }],
      },
      providerModel: profile.modelId,
      providerFingerprint: 'artifact-b',
    }));
    await expect(
      stage({ repository, adapter: drifted }).value.answer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck: async () => true,
      }),
    ).resolves.toMatchObject({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' });
  });

  it('requires and expires a mutable-alias drift fingerprint', async () => {
    let now = 1_000;
    const repository = new MemoryQualificationRepository();
    const { value } = stage({ repository, nowMs: () => now });
    await value.qualify({ modelIdentityKind: 'MUTABLE_ALIAS', signal: callSignal });
    expect(value.status().state).toBe('QUALIFIED');
    now += 24 * 60 * 60 * 1_000 + 1;
    await expect(
      value.answer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck: async () => true,
      }),
    ).resolves.toMatchObject({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUALIFICATION_EXPIRED' });
  });

  it('qualifies a candidate policy independently and uses its exact receipt for evaluation preview', async () => {
    const { value, repository } = stage();
    await value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: callSignal });
    const policyPayloadDigest = 'e'.repeat(64);
    const mode = 'L1V0N0R0' as const;
    const plan = value.evaluationQualificationPlan({ mode, policyPayloadDigest });
    expect(plan.state).toBe('READY');
    if (plan.state !== 'READY') throw new Error('candidate qualification plan unavailable');
    const attempt = { beforeSend: vi.fn(), settle: vi.fn(), bindProfile: vi.fn() };
    let fingerprint: string | null | undefined;
    for (let caseIndex = 0; caseIndex < plan.caseCount; caseIndex += 1) {
      fingerprint = await value.runEvaluationQualificationCase({
        plan,
        mode,
        policyPayloadDigest,
        caseIndex,
        expectedFingerprint: fingerprint,
        deadlineMs: Date.now() + 30_000,
        signal: callSignal,
        attempt,
      });
    }
    expect(attempt.bindProfile).toHaveBeenCalledTimes(plan.caseCount);
    expect(repository.latest(plan.bindingDigest, mode)).toBeNull();
    value.saveEvaluationQualification({ plan, mode, policyPayloadDigest, providerFingerprint: fingerprint ?? null, qualifiedAtMs: 1_000 });
    expect(value.evaluationQualificationPlan({ mode, policyPayloadDigest }).state).toBe('QUALIFIED');
    await expect(
      value.previewAnswer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck: async () => true,
        attempt,
        policyPayloadDigest,
        profileRef: plan.profileRef,
      }),
    ).resolves.toMatchObject({ kind: 'ANSWER', bindingDigest: plan.bindingDigest });
    await expect(
      value.previewAnswer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck: async () => true,
        attempt,
        policyPayloadDigest: 'f'.repeat(64),
        profileRef: plan.profileRef,
      }),
    ).resolves.toMatchObject({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUALIFICATION_REQUIRED' });
  });

  it('qualifies an exact verified backup for evaluation without using it for production answers', async () => {
    const backup = { ...profile, profileId: 'llm-backup', modelId: 'backup-2026-08-01', state: 'verified' as const, generation: 1 };
    let profiles: readonly CognitionModelProfile[] = [profile, backup];
    const { value } = stage({
      profiles: () => profiles,
      adapter: model(async (request) => ({
        output: request.question.includes('not stated')
          ? { kind: 'ABSTAIN', reasonCode: 'INSUFFICIENT_EVIDENCE' }
          : { kind: 'ANSWER', claims: [{ text: request.evidence[0]!.quote, citations: [request.evidence[0]!.alias] }] },
        providerModel: backup.modelId,
        providerFingerprint: 'backup-artifact',
      })),
    });
    const mode = 'L1V0N0R0' as const;
    const policyPayloadDigest = 'd'.repeat(64);
    const profileRef = { profileId: backup.profileId, generation: backup.generation };
    expect(value.evaluationQualificationPlan({ mode, policyPayloadDigest, profileRef }).state).toBe('IDENTITY_KIND_REQUIRED');
    const plan = value.evaluationQualificationPlan({ mode, policyPayloadDigest, profileRef, modelIdentityKind: 'IMMUTABLE_REVISION' });
    if (plan.state !== 'READY') throw new Error('verified backup qualification unavailable');
    const attempt = { beforeSend: vi.fn(), settle: vi.fn(), bindProfile: vi.fn() };
    let fingerprint: string | null | undefined;
    for (let caseIndex = 0; caseIndex < plan.caseCount; caseIndex += 1) {
      fingerprint = await value.runEvaluationQualificationCase({
        plan,
        mode,
        policyPayloadDigest,
        caseIndex,
        expectedFingerprint: fingerprint,
        deadlineMs: Date.now() + 30_000,
        signal: callSignal,
        attempt,
      });
    }
    value.saveEvaluationQualification({ plan, mode, policyPayloadDigest, providerFingerprint: fingerprint ?? null, qualifiedAtMs: 1_000 });
    expect(value.evaluationQualificationPlan({ mode, policyPayloadDigest, profileRef }).state).toBe('QUALIFIED');
    expect(value.evaluationQualificationPlan({ mode, policyPayloadDigest, profileRef, modelIdentityKind: 'MUTABLE_ALIAS' }).state).toBe('READY');
    expect(value.status().state).toBe('UNQUALIFIED');
    await expect(
      value.answer({ question: 'How many trees?', retrievalTrace: trace, candidates, deadlineMs: 5_000, signal: callSignal, recheck: async () => true }),
    ).resolves.toMatchObject({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUALIFICATION_REQUIRED' });
    await expect(
      value.previewAnswer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck: async () => true,
        attempt,
        policyPayloadDigest,
        profileRef,
      }),
    ).resolves.toMatchObject({ kind: 'ANSWER', bindingDigest: plan.bindingDigest });
    profiles = [profile, { ...backup, state: 'candidate' }];
    expect(value.evaluationQualificationPlan({ mode, policyPayloadDigest, profileRef }).state).toBe('PROFILE_UNAVAILABLE');
  });

  it('degrades typed provider failures but never hides an unexpected owner defect', async () => {
    const repository = new MemoryQualificationRepository();
    await stage({ repository }).value.qualify({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: callSignal });
    const providerFailure = stage({
      repository,
      adapter: model(async () => {
        throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'bad model output');
      }),
    }).value;
    await expect(
      providerFailure.answer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck: async () => true,
      }),
    ).resolves.toMatchObject({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'MODEL_FAILURE' });

    const ownerDefect = new Error('owner recheck defect');
    const recheck = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(ownerDefect);
    await expect(
      stage({ repository }).value.answer({
        question: 'How many trees?',
        retrievalTrace: trace,
        candidates,
        deadlineMs: 5_000,
        signal: callSignal,
        recheck,
      }),
    ).rejects.toBe(ownerDefect);
  });
});
