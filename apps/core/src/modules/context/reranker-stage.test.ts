import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import { type CognitionModelCallOptions, CognitionModelTransientFailure } from '../cognition/cognition-model-port.js';
import { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { type CognitionModelProfile, freezeModelDestination } from '../user-control/user-control-contract.js';
import type { PreRerankCandidateSelection } from './context-contract.js';
import { RerankerStage } from './reranker-stage.js';

const revision = (revisionId: string, statement: string): CurrentCognitionRevision => ({
  revisionId,
  cognitionId: `cognition-${revisionId}`,
  statement,
  type: 'UserPreference',
  applicability: {
    summary: 'global',
    activities: [],
    objects: [],
    toolsTechnologies: [],
    environments: [],
    audiences: [],
  },
  allowedInfluence: ['RETRIEVAL'],
  temporalValidity: { kind: 'STANDING' },
  uncertainty: 0.1,
  assertion: 'USER_CONFIRMED',
  provenanceHealth: 'HEALTHY',
  conflictNotice: null,
  revisionCreatedAtMs: 1,
  sourceIds: ['source-1'],
  evidenceRefs: [
    {
      evidenceSpanId: `span-${revisionId}`,
      sourceRevisionId: `source-${revisionId}`,
      linkRole: 'BASIS',
      ordinal: 0,
    },
  ],
});

describe('RerankerStage exact-purpose InputCut', () => {
  let directory: string;
  let database: SqliteDatabase;
  let dataLifecycle: DataLifecycle;
  let profile: CognitionModelProfile;
  const candidates = [revision('revision-1', 'first'), revision('revision-2', 'second')];
  let currentCandidates: readonly CurrentCognitionRevision[];
  let eligibilityCurrent: boolean;
  let deadlineNowMs: number;
  const recheckEligibility = vi.fn(async () => eligibilityCurrent);
  const rerank = vi.fn(
    async (
      {
        candidates: inputs,
      }: {
        candidates: readonly { alias: string; text: string }[];
      },
      _options: CognitionModelCallOptions,
    ) => inputs.map(({ alias }) => alias).reverse(),
  );

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sapilume-reranker-stage-'));
    database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, new ReadModelStore(database)));
    profile = {
      profileId: 'reranker-1',
      role: 'RERANKER',
      adapterKind: 'OPENAI_COMPATIBLE',
      endpointUrl: 'https://models.example.com/v1/rerank',
      modelId: 'rerank-1',
      destination: freezeModelDestination('https://models.example.com/v1/rerank')!,
      credentialRef: null,
      credentialFingerprint: null,
      limits: { kind: 'RERANKER', candidateLimit: 50, timeoutMs: 1_000 },
      capabilityFingerprint: `sha256:${'b'.repeat(64)}`,
      state: 'active',
      generation: 1,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    currentCandidates = candidates;
    eligibilityCurrent = true;
    deadlineNowMs = 0;
    recheckEligibility.mockClear();
    rerank.mockClear();
    rerank.mockImplementation(async ({ candidates: inputs }) => inputs.map(({ alias }) => alias).reverse());
  });

  afterEach(() => {
    productionResourceCleanupPolicy.run('Context stage fixture cleanup failed', [
      () => database.close(),
      () => rmSync(directory, { recursive: true, force: true }),
    ]);
  });

  const selection = (): PreRerankCandidateSelection => ({
    cognitionWatermark: '2',
    contextWatermark: 3,
    candidateRefs: candidates.map(({ revisionId, cognitionId }) => ({ revisionId, cognitionId })),
    protectedCount: 0,
    retrievalTrace: {
      evaluatedAtMs: 10,
      cognitionWatermark: '2',
      contextWatermark: 3,
      eligibilityDigest: 'a'.repeat(64),
      deletionGeneration: 0,
      eligibleCount: 2,
      rejectionCounts: {
        DELIVERY_DENIED: 0,
        INFLUENCE_NOT_RETRIEVAL: 0,
        NOT_YET_EFFECTIVE: 0,
        TEMPORALLY_EXPIRED: 0,
      },
      lexicalCandidateCount: 2,
      lexicalState: 'USED',
      vectorCandidateCount: 0,
      vectorState: 'DISABLED_PERMISSION',
      vectorReceipt: null,
      relationCandidateCount: 0,
      relationState: 'NOT_USED_NO_MATCHES',
    },
  });

  const stage = () =>
    new RerankerStage({
      cognition: {
        readCurrent: (ids) => currentCandidates.filter(({ revisionId }) => ids.includes(revisionId)),
      },
      dataLifecycle,
      profiles: () => [profile],
      userId: () => 'user-1',
      credentials: new InMemorySecureCredentialStore(),
      credentialService: 'reranker-test',
      adapterFactory: () => ({ rerank }),
      deadlineNowMs: () => deadlineNowMs,
      wallNowMs: () => 100,
    });

  const rerankSelection = (overrides: { deadlineMs?: number; signal?: AbortSignal; sourceIds?: readonly string[] } = {}) =>
    stage().rerank({
      selection: selection(),
      queryText: 'which preference applies?',
      deadlineMs: overrides.deadlineMs ?? 1_000,
      signal: overrides.signal ?? new AbortController().signal,
      recheckEligibility,
      ...(overrides.sourceIds === undefined ? {} : { sourceIds: overrides.sourceIds }),
    });

  const grantRerank = (purpose: 'RERANK' | 'EVOLUTION_EVALUATION' = 'RERANK', source?: string) =>
    dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: 'user-1',
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: profile.profileId,
        profileGeneration: profile.generation,
        modelRole: 'RERANKER',
        modelPurpose: purpose,
        destinationFingerprint: modelDestinationFingerprint(profile.destination),
        ...(source === undefined ? {} : { source }),
      }),
    });

  it('requires the exact query and candidate Sources and blocks revocation at physical send', async () => {
    grantRerank('RERANK', 'source-1');
    expect((await rerankSelection({ sourceIds: ['query-source'] })).retrievalTrace.rerankState).toBe('DISABLED_PERMISSION');
    expect(rerank).not.toHaveBeenCalled();
    const query = grantRerank('RERANK', 'query-source');
    const result = await rerankSelection({ sourceIds: ['query-source'] });
    expect(result.retrievalTrace.rerankState).toBe('USED');
    expect(result.retrievalTrace.rerankReceipt!.inputPermissions).toHaveLength(2);
    const sent = vi.fn();
    rerank.mockImplementationOnce(async (request, options) => {
      dataLifecycle.revokeGrant(query.permissionId);
      await options.attempt!.beforeSend();
      sent();
      return request.candidates.map((candidate) => candidate.alias);
    });
    expect((await rerankSelection({ sourceIds: ['query-source'] })).retrievalTrace.rerankState).toBe('DISABLED_FAILURE');
    expect(sent).not.toHaveBeenCalled();
  });

  it('sends zero candidate bytes without the separate exact RERANK grant', async () => {
    const result = await rerankSelection();

    expect(result.candidateRefs).toEqual(selection().candidateRefs);
    expect(result.retrievalTrace).toMatchObject({
      rerankCandidateCount: 0,
      rerankState: 'DISABLED_PERMISSION',
      rerankReceipt: null,
    });
    expect(rerank).not.toHaveBeenCalled();
  });

  it('requires an independent evaluation grant and never treats it as a production grant', async () => {
    const production = grantRerank();
    const evaluationInput = {
      selection: selection(),
      queryText: 'which preference applies?',
      deadlineMs: 1_000,
      signal: new AbortController().signal,
      purpose: 'EVOLUTION_EVALUATION' as const,
      attempt: { beforeSend: vi.fn(), settle: vi.fn() },
      recheckEligibility,
    };
    expect((await stage().rerank(evaluationInput)).retrievalTrace.rerankState).toBe('DISABLED_PERMISSION');
    expect(rerank).not.toHaveBeenCalled();
    grantRerank('EVOLUTION_EVALUATION');
    expect((await stage().rerank(evaluationInput)).retrievalTrace.rerankState).toBe('USED');
    expect(rerank).toHaveBeenCalledTimes(1);
    dataLifecycle.revokeGrant(production.permissionId);
    expect((await rerankSelection()).retrievalTrace.rerankState).toBe('DISABLED_PERMISSION');
    expect(rerank).toHaveBeenCalledTimes(1);
  });

  it('reorders only the exact local candidate cut under an exact RERANK grant', async () => {
    const grant = grantRerank();
    const signal = new AbortController().signal;
    const result = await rerankSelection({ signal });

    expect(result.candidateRefs.map(({ revisionId }) => revisionId)).toEqual(['revision-2', 'revision-1']);
    expect(result.retrievalTrace).toMatchObject({
      rerankCandidateCount: 2,
      rerankState: 'USED',
      rerankReceipt: {
        profileId: profile.profileId,
        permissionId: grant.permissionId,
        permissionGeneration: grant.generation,
        candidateDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
    expect(rerank).toHaveBeenCalledTimes(1);
    expect(recheckEligibility).toHaveBeenCalledTimes(2);
    const wire = rerank.mock.calls[0]![0];
    expect(wire.candidates.map(({ text }) => text)).toEqual(['first', 'second']);
    expect(JSON.stringify(wire)).not.toMatch(/revision-|cognition-|source-|permission|deletion|provenance/iu);
    expect(rerank.mock.calls[0]![1].signal).toBe(signal);
  });

  it('never sends or reorders a protected Context anchor', async () => {
    grantRerank();
    const third = revision('revision-3', 'third');
    currentCandidates = [...candidates, third];
    const selected = selection();
    const result = await stage().rerank({
      selection: {
        ...selected,
        candidateRefs: [...selected.candidateRefs, { revisionId: third.revisionId, cognitionId: third.cognitionId }],
        protectedCount: 1,
      },
      queryText: 'which item applies?',
      deadlineMs: 1_000,
      signal: new AbortController().signal,
      recheckEligibility,
    });

    expect(result.candidateRefs.map(({ revisionId }) => revisionId)).toEqual(['revision-1', 'revision-3', 'revision-2']);
    expect(rerank.mock.calls[0]?.[0].candidates.map(({ text }) => text)).toEqual(['second', 'third']);
  });

  it('discards a remote order when its exact grant drifts in flight', async () => {
    const grant = grantRerank();
    rerank.mockImplementationOnce(async ({ candidates: inputs }) => {
      dataLifecycle.revokeGrant(grant.permissionId);
      return inputs.map(({ alias }) => alias).reverse();
    });

    const result = await rerankSelection();

    expect(result.candidateRefs).toEqual(selection().candidateRefs);
    expect(result.retrievalTrace).toMatchObject({
      rerankCandidateCount: 2,
      rerankState: 'DISABLED_STALE',
      rerankReceipt: null,
    });
  });

  it('keeps provenance-incomplete candidates local and preserves pre-rerank order', async () => {
    grantRerank();
    currentCandidates = [{ ...candidates[0]!, provenanceHealth: 'MISSING' }, candidates[1]!];

    const result = await rerankSelection();

    expect(result.candidateRefs).toEqual(selection().candidateRefs);
    expect(result.retrievalTrace.rerankState).toBe('DISABLED_PROVENANCE');
    expect(rerank).not.toHaveBeenCalled();
  });

  it('keeps the exact cut local when the profile limit cannot compare two candidates', async () => {
    grantRerank();
    profile = {
      ...profile,
      limits: { kind: 'RERANKER', candidateLimit: 1, timeoutMs: 1_000 },
    };

    const result = await rerankSelection();

    expect(rerank).not.toHaveBeenCalled();
    expect(result.candidateRefs).toEqual(selection().candidateRefs);
    expect(result.retrievalTrace).toMatchObject({
      rerankCandidateCount: 0,
      rerankState: 'DISABLED_POLICY',
    });
  });

  it('does not start remote work without enough final-recheck deadline reserve', async () => {
    grantRerank();
    const result = await rerankSelection({ deadlineMs: 100 });
    expect(result.retrievalTrace.rerankState).toBe('DISABLED_DEADLINE');
    expect(rerank).not.toHaveBeenCalled();
  });

  it('recomputes the deadline after the pre-egress fence before starting remote work', async () => {
    grantRerank();
    recheckEligibility.mockImplementationOnce(async () => {
      deadlineNowMs = 950;
      return true;
    });

    const result = await rerankSelection();

    expect(result.retrievalTrace.rerankState).toBe('DISABLED_DEADLINE');
    expect(rerank).not.toHaveBeenCalled();
  });

  it('sends zero candidate bytes when the exact grant is revoked during the asynchronous pre-egress recheck', async () => {
    const grant = grantRerank();
    let releaseRecheck!: () => void;
    let reportRecheckStarted!: () => void;
    const recheckStarted = new Promise<void>((resolve) => {
      reportRecheckStarted = resolve;
    });
    const recheckGate = new Promise<void>((resolve) => {
      releaseRecheck = resolve;
    });
    recheckEligibility.mockImplementationOnce(async () => {
      reportRecheckStarted();
      await recheckGate;
      return true;
    });

    const pending = rerankSelection();
    await recheckStarted;
    dataLifecycle.revokeGrant(grant.permissionId);
    releaseRecheck();
    const result = await pending;

    expect(result.candidateRefs).toEqual(selection().candidateRefs);
    expect(result.retrievalTrace).toMatchObject({ rerankCandidateCount: 0, rerankState: 'DISABLED_STALE', rerankReceipt: null });
    expect(rerank).not.toHaveBeenCalled();
  });

  it('sends zero candidate bytes when the profile generation changes during the asynchronous pre-egress recheck', async () => {
    grantRerank();
    let releaseRecheck!: () => void;
    let reportRecheckStarted!: () => void;
    const recheckStarted = new Promise<void>((resolve) => {
      reportRecheckStarted = resolve;
    });
    const recheckGate = new Promise<void>((resolve) => {
      releaseRecheck = resolve;
    });
    recheckEligibility.mockImplementationOnce(async () => {
      reportRecheckStarted();
      await recheckGate;
      return true;
    });

    const pending = rerankSelection();
    await recheckStarted;
    profile = { ...profile, generation: profile.generation + 1 };
    releaseRecheck();
    const result = await pending;

    expect(result.candidateRefs).toEqual(selection().candidateRefs);
    expect(result.retrievalTrace).toMatchObject({ rerankCandidateCount: 0, rerankState: 'DISABLED_STALE', rerankReceipt: null });
    expect(rerank).not.toHaveBeenCalled();
  });

  it('sends zero candidate bytes when the exact candidate cut changes during the asynchronous pre-egress recheck', async () => {
    grantRerank();
    let releaseRecheck!: () => void;
    let reportRecheckStarted!: () => void;
    const recheckStarted = new Promise<void>((resolve) => {
      reportRecheckStarted = resolve;
    });
    const recheckGate = new Promise<void>((resolve) => {
      releaseRecheck = resolve;
    });
    recheckEligibility.mockImplementationOnce(async () => {
      reportRecheckStarted();
      await recheckGate;
      return true;
    });

    const pending = rerankSelection();
    await recheckStarted;
    currentCandidates = [candidates[1]!];
    releaseRecheck();
    const result = await pending;

    expect(result.candidateRefs).toEqual(selection().candidateRefs);
    expect(result.retrievalTrace).toMatchObject({ rerankCandidateCount: 0, rerankState: 'DISABLED_STALE', rerankReceipt: null });
    expect(rerank).not.toHaveBeenCalled();
  });

  it('records an attempted candidate count without an adoption receipt when the remote call fails', async () => {
    grantRerank();
    rerank.mockRejectedValueOnce(new CognitionModelTransientFailure('MODEL_NETWORK_TRANSIENT', 'synthetic network failure'));
    const result = await rerankSelection();
    expect(result.candidateRefs).toEqual(selection().candidateRefs);
    expect(result.retrievalTrace).toMatchObject({
      rerankCandidateCount: 2,
      rerankState: 'DISABLED_FAILURE',
      rerankReceipt: null,
    });
  });

  it('discards a remote order when a candidate head changes in flight', async () => {
    grantRerank();
    rerank.mockImplementationOnce(async ({ candidates: inputs }) => {
      currentCandidates = [candidates[1]!];
      return inputs.map(({ alias }) => alias).reverse();
    });
    const result = await rerankSelection();
    expect(result.candidateRefs).toEqual(selection().candidateRefs);
    expect(result.retrievalTrace.rerankState).toBe('DISABLED_STALE');
  });

  it('sends zero candidate bytes when the owner eligibility cut drifts before egress', async () => {
    grantRerank();
    eligibilityCurrent = false;

    const result = await rerankSelection();

    expect(result.candidateRefs).toEqual(selection().candidateRefs);
    expect(result.retrievalTrace.rerankState).toBe('DISABLED_STALE');
    expect(rerank).not.toHaveBeenCalled();
  });

  it('discards the remote order when owner eligibility drifts in flight', async () => {
    grantRerank();
    rerank.mockImplementationOnce(async ({ candidates: inputs }) => {
      eligibilityCurrent = false;
      return inputs.map(({ alias }) => alias).reverse();
    });

    const result = await rerankSelection();

    expect(result.candidateRefs).toEqual(selection().candidateRefs);
    expect(result.retrievalTrace.rerankState).toBe('DISABLED_STALE');
  });
});
