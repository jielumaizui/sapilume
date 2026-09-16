import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { SqliteModelProfileRepository } from '../../adapters/sqlite/model-profile-repository.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { CognitionVectorQueryCapacityExceeded, CognitionVectorStoreCorrupt, SqliteCognitionVectorStore } from '../../adapters/sqlite/cognition-vector-store.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { UserControl } from '../user-control/user-control.js';
import { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { ModelProfileService } from '../../application/model-profiles.js';
import { BoundedRetryPolicy } from '../../support/durable-work/bounded-retry-policy.js';
import { OpenAiCompatibleEmbeddingAdapter } from '../../adapters/remote-model/openai-compatible-embedding-adapter.js';
import type { ModelTransport } from '../../adapters/remote-model/openai-compatible-transport.js';
import { CognitionModelPermanentFailure } from '../cognition/cognition-model-port.js';
import type { CognitionLexicalProjection } from '../cognition/cognition-contract.js';
import { CognitionVectorGeneration, VectorGenerationStale, type CognitionVectorSource, type EmbeddingAdapterFactory } from './cognition-vector-generation.js';

function digest(...values: string[]): string {
  return createHash('sha256').update(values.join('\0')).digest('hex');
}

class FakeVectorSource implements CognitionVectorSource {
  readonly projections = new Map<string, CognitionLexicalProjection>();
  watermark = 1;

  cognitionHeadIdentity() {
    const refs = this.listCurrentRevisionRefs();
    return {
      watermark: this.watermark,
      currentHeadDigest: digest(...refs.flatMap((ref) => [ref.cognitionId, ref.revisionId])),
      activeHeadCount: refs.length,
    };
  }

  readLexicalProjection(revisionId: string) {
    return this.projections.get(revisionId) ?? null;
  }

  listCurrentRevisionRefs() {
    return [...this.projections.values()]
      .map(({ revisionId, cognitionId }) => ({ revisionId, cognitionId }))
      .sort((left, right) => left.revisionId.localeCompare(right.revisionId));
  }
}

describe('CognitionVectorGeneration', () => {
  let dir: string;
  let db: SqliteDatabase;
  let source: FakeVectorSource;
  let dataLifecycle: DataLifecycle;
  let userControl: UserControl;
  let generation: CognitionVectorGeneration;
  let embeddingAdapterFactory: EmbeddingAdapterFactory;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-vector-generation-'));
    db = openDatabase(join(dir, 'test.db'), 5_000);
    runMigrations(db, defaultMigrationsDir);
    source = new FakeVectorSource();
    source.projections.set('revision-a', {
      revisionId: 'revision-a',
      cognitionId: 'cognition-a',
      statement: 'alpha',
      type: 'WorldClaim',
      applicability: {
        summary: 'test',
        activities: [],
        objects: [],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
      },
      temporalValidity: { kind: 'STANDING' },
    });
    source.projections.set('revision-b', {
      revisionId: 'revision-b',
      cognitionId: 'cognition-b',
      statement: 'beta',
      type: 'WorldClaim',
      applicability: {
        summary: 'test',
        activities: [],
        objects: [],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
      },
      temporalValidity: { kind: 'STANDING' },
    });
    userControl = new UserControl(new SqliteUserControlRepository(db), new SqliteModelProfileRepository(db));
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
    const credentials = new InMemorySecureCredentialStore();
    embeddingAdapterFactory = () => ({
      embed: async (input: string) => (input.includes('alpha') ? new Float32Array([1, 0]) : new Float32Array([0, 1])),
    });
    const profiles = new ModelProfileService({
      userControl,
      dataLifecycle,
      credentials,
      credentialServiceFor: () => 'test.embedding',
      credentialAccountFor: (_role, profileId, versionId) => `${profileId}-${versionId}`,
      distillationReserves: () => ({ systemReserveTokens: 1, outputReserveTokens: 1 }),
      cognitionAdapterFactory: () => {
        throw new Error('not used');
      },
      embeddingAdapterFactory,
      rerankerAdapterFactory: () => {
        throw new Error('not used');
      },
      transact: <T>(operation: () => T): T => db.transaction(operation),
      onEvidenceAnswerAvailabilityChanged: () => {},
    });
    const candidate = await profiles.saveModelProfile({
      role: 'EMBEDDING',
      endpointUrl: 'https://models.example.com/v1/embeddings',
      modelId: 'embed-v1',
      credential: { action: 'clear' },
      limits: { kind: 'EMBEDDING', dimension: 2, timeoutMs: 30_000 },
    });
    const verified = await profiles.smokeModelProfile({ role: 'EMBEDDING', profileId: candidate.profileId });
    const active = await profiles.activateModelProfile({
      role: 'EMBEDDING',
      profileId: verified.profileId,
      expectedGeneration: verified.generation,
    });
    const userId = userControl.getState().userId;
    dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: active.profileId,
        profileGeneration: active.generation,
        modelRole: 'EMBEDDING',
        modelPurpose: 'EMBEDDING_INDEX',
        destinationFingerprint: active.destinationFingerprint,
      }),
    });
    generation = new CognitionVectorGeneration({
      store: new SqliteCognitionVectorStore(db),
      source,
      dataLifecycle,
      profiles: () => userControl.listCognitionModelProfiles(),
      userId: () => userId,
      credentials,
      credentialService: 'test.embedding',
      adapterFactory: (input) => embeddingAdapterFactory(input),
      retryPolicy: new BoundedRetryPolicy({ maxAttempts: 3, baseDelayMs: 1, jitterRatio: 0 }),
      claimLeaseMs: 30_000,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function completeRebuild(): Promise<void> {
    const nowMs = Date.now();
    generation.requestRebuild(nowMs);
    for (const claim of generation.claimDue(nowMs, 10)) {
      await generation.executeClaim(claim, new AbortController().signal);
    }
  }

  it('builds locally and atomically activates one exact owner generation', async () => {
    dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: userControl.getState().userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: userControl.listCognitionModelProfiles()[0]!.profileId,
        profileGeneration: 1,
        modelRole: 'EMBEDDING',
        modelPurpose: 'EMBEDDING_QUERY',
        destinationFingerprint: modelDestinationFingerprint(userControl.listCognitionModelProfiles()[0]!.destination),
      }),
    });
    await completeRebuild();
    const status = generation.status();
    expect(status).toMatchObject({ readiness: 'CURRENT', active: { expectedItemCount: 2 } });
    expect(generation.queryAdmission()).toMatchObject({
      generationId: status.active?.generationId,
      cognitionWatermark: source.cognitionHeadIdentity().watermark,
      deletionGeneration: dataLifecycle.ownerGenerations().deletionGeneration,
      indexPermissionGeneration: 1,
    });
  });

  it('scores only the exact revision relation supplied by the Context owner', async () => {
    await completeRebuild();
    const active = generation.status().active!;
    expect(
      new SqliteCognitionVectorStore(db).query({
        generationId: active.generationId,
        eligibleRevisionIds: ['revision-b'],
        queryVector: Float32Array.from([1, 0]),
        limit: 10,
      }),
    ).toEqual([
      {
        revisionId: 'revision-b',
        cognitionId: 'cognition-b',
        score: 0,
      },
    ]);
  });

  it('reports the exact eligible-set byte bound as capacity, not owner corruption', () => {
    const eligibleRevisionIds = Array.from({ length: 70_000 }, (_, index) => String(index).padEnd(256, 'x'));
    expect(() =>
      new SqliteCognitionVectorStore(db).query({
        generationId: 'not-read-after-capacity-check',
        eligibleRevisionIds,
        queryVector: Float32Array.from([1, 0]),
        limit: 10,
      }),
    ).toThrow(CognitionVectorQueryCapacityExceeded);
  });

  it('keeps the old active generation when a new build drifts before egress', async () => {
    await completeRebuild();
    const oldId = generation.status().active!.generationId;
    generation.requestRebuild(2_000);
    const [claim] = generation.claimDue(2_000, 1);
    source.watermark += 1;
    await expect(generation.executeClaim(claim!, new AbortController().signal)).rejects.toBeInstanceOf(VectorGenerationStale);
    generation.failClaim(claim!, { errorCode: 'VECTOR_GENERATION_STALE' });
    expect(generation.status().active?.generationId).toBe(oldId);
    expect(generation.status().building).toBeNull();
    expect(generation.status().failed).toMatchObject({
      status: 'FAILED',
      lastErrorCode: 'VECTOR_GENERATION_STALE',
    });
  });

  it('replaces the old active only after a second complete generation validates', async () => {
    await completeRebuild();
    const oldId = generation.status().active!.generationId;
    await completeRebuild();
    const nextId = generation.status().active!.generationId;
    expect(nextId).not.toBe(oldId);
    expect(db.get(`SELECT status FROM app_cognition_vector_generations WHERE generation_id = ?`, oldId)).toBeUndefined();
    expect(db.get<{ count: number }>(`SELECT count(*) AS count FROM app_cognition_vector_generations`)?.count).toBe(1);
  });

  it('bounds terminal generations to the latest failure and clears it on success', async () => {
    await completeRebuild();
    embeddingAdapterFactory = () => ({
      embed: async () => {
        throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'synthetic invalid output');
      },
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      generation.requestRebuild(2_000 + attempt);
      const [claim] = generation.claimDue(2_000 + attempt, 1);
      await expect(generation.executeClaim(claim!, new AbortController().signal)).rejects.toMatchObject({
        code: 'MODEL_OUTPUT_INVALID',
      });
      generation.failClaim(claim!, { errorCode: 'MODEL_OUTPUT_INVALID' });
    }
    expect(db.get<{ count: number }>(`SELECT count(*) AS count FROM app_cognition_vector_generations WHERE status = 'FAILED'`)?.count).toBe(1);
    expect(generation.status().failed?.lastErrorCode).toBe('MODEL_OUTPUT_INVALID');

    embeddingAdapterFactory = () => ({
      embed: async (input: string) => (input.includes('alpha') ? new Float32Array([1, 0]) : new Float32Array([0, 1])),
    });
    await completeRebuild();
    expect(generation.status().failed).toBeNull();
    expect(db.get<{ count: number }>(`SELECT count(*) AS count FROM app_cognition_vector_generations`)?.count).toBe(1);
  });

  it('composes the real remote adapter with the non-empty owner path', async () => {
    const requests: unknown[] = [];
    const transport: ModelTransport = async (_url, init) => {
      const body = JSON.parse(init.body) as { input: string[]; model: string };
      requests.push(body);
      const first = body.input[0] ?? '';
      return new Response(
        JSON.stringify({
          model: body.model,
          data: [{ index: 0, embedding: first.includes('alpha') ? [3, 4] : [4, 3] }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    embeddingAdapterFactory = (input) =>
      new OpenAiCompatibleEmbeddingAdapter({
        ...input,
        transport,
      });

    await completeRebuild();
    expect(requests).toEqual([
      { model: 'embed-v1', input: ['alpha'], encoding_format: 'float' },
      { model: 'embed-v1', input: ['beta'], encoding_format: 'float' },
    ]);
  });

  it('recovers an expired claim after a crash while retaining the old active generation', async () => {
    await completeRebuild();
    const oldId = generation.status().active!.generationId;
    generation.requestRebuild(2_000);
    expect(generation.claimDue(2_000, 1)).toHaveLength(1);
    expect(generation.recoverExpiredClaims(32_001)).toBe(1);
    expect(generation.status()).toMatchObject({
      readiness: 'BUILDING',
      active: { generationId: oldId },
    });
    for (const claim of generation.claimDue(32_001, 10)) {
      await generation.executeClaim(claim, new AbortController().signal);
    }
    expect(generation.status()).toMatchObject({
      readiness: 'CURRENT',
      active: { status: 'ACTIVE' },
      building: null,
    });
  });

  it('makes grant revocation immediately invalidate local vector eligibility', async () => {
    await completeRebuild();
    const grant = dataLifecycle.listUseOverviews().find((overview) => overview.useKind === 'MODEL_PROCESSING')!.grants[0]!;
    dataLifecycle.revokeGrant(grant.permissionId);
    expect(generation.status().readiness).toBe('STALE');
  });

  it('does not disguise vector-store corruption as ordinary staleness', () => {
    vi.spyOn(SqliteCognitionVectorStore.prototype, 'activeGeneration').mockImplementationOnce(() => {
      throw new CognitionVectorStoreCorrupt();
    });
    expect(() => generation.status()).toThrow(CognitionVectorStoreCorrupt);
  });
});
