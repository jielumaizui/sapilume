import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { freezeModelDestination, type CognitionModelProfile } from '../user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { CognitionModelCallOptions } from '../cognition/cognition-model-port.js';
import type { VectorQueryAdmission } from './cognition-vector-generation.js';
import { EmbeddingQueryStage } from './embedding-query-stage.js';

describe('Embedding Query exact-purpose stage', () => {
  let directory: string;
  let database: SqliteDatabase;
  let dataLifecycle: DataLifecycle;
  let profile: CognitionModelProfile;
  let admission: VectorQueryAdmission;
  const embed = vi.fn(async (_input: string, _options: CognitionModelCallOptions) => Float32Array.from([1, 0]));

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sapilume-embedding-query-'));
    database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, new ReadModelStore(database)));
    const destination = freezeModelDestination('https://models.example.com/v1/embeddings')!;
    profile = {
      profileId: 'embedding-1',
      role: 'EMBEDDING',
      adapterKind: 'OPENAI_COMPATIBLE',
      endpointUrl: 'https://models.example.com/v1/embeddings',
      modelId: 'embed-1',
      destination,
      credentialRef: null,
      credentialFingerprint: null,
      limits: { kind: 'EMBEDDING', dimension: 2, timeoutMs: 1_000 },
      capabilityFingerprint: `sha256:${'b'.repeat(64)}`,
      state: 'active',
      generation: 1,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    admission = {
      generationId: 'vector-1',
      profileId: profile.profileId,
      profileGeneration: profile.generation,
      destinationFingerprint: modelDestinationFingerprint(destination),
      capabilityFingerprint: profile.capabilityFingerprint!,
      modelId: profile.modelId,
      dimension: 2,
      indexPermissionId: 'index-grant',
      indexPermissionGeneration: 1,
      deletionGeneration: 0,
      cognitionWatermark: 1,
      currentHeadDigest: 'a'.repeat(64),
    };
    embed.mockClear();
  });

  afterEach(() => {
    productionResourceCleanupPolicy.run('Context stage fixture cleanup failed', [
      () => database.close(),
      () => rmSync(directory, { recursive: true, force: true }),
    ]);
  });

  function stage(): EmbeddingQueryStage {
    return new EmbeddingQueryStage({
      vectors: { queryAdmission: () => admission },
      dataLifecycle,
      profiles: () => [profile],
      userId: () => 'user-1',
      credentials: new InMemorySecureCredentialStore(),
      credentialService: 'embedding-test',
      adapterFactory: () => ({ embed }),
    });
  }

  function grantQuery(purpose: 'EMBEDDING_QUERY' | 'EVOLUTION_EVALUATION' = 'EMBEDDING_QUERY', source?: string) {
    return dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: 'user-1',
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: profile.profileId,
        profileGeneration: profile.generation,
        modelRole: 'EMBEDDING',
        modelPurpose: purpose,
        destinationFingerprint: modelDestinationFingerprint(profile.destination),
        ...(source === undefined ? {} : { source }),
      }),
    });
  }

  it('uses a Source grant for its exact query and blocks an outside Source and a revoked physical send', async () => {
    const grant = grantQuery('EMBEDDING_QUERY', 'source-1');
    const request = { queryText: 'selected exact source query', sourceIds: ['source-1'], deadlineMs: Date.now() + 1000, signal: new AbortController().signal };
    expect((await stage().prepare(request)).state).toBe('USED');
    expect((await stage().prepare({ ...request, sourceIds: ['source-2'] })).state).toBe('DISABLED_PERMISSION');
    expect(embed).toHaveBeenCalledTimes(1);
    const sent = vi.fn();
    embed.mockImplementationOnce(async (_text, options) => {
      dataLifecycle.revokeGrant(grant.permissionId);
      await options.attempt!.beforeSend();
      sent();
      return Float32Array.from([1, 0]);
    });
    expect((await stage().prepare(request)).state).toBe('DISABLED_FAILURE');
    expect(sent).not.toHaveBeenCalled();
  });

  it('sends zero query bytes without the separate exact QUERY grant', async () => {
    await expect(
      stage().prepare({
        queryText: 'real user query',
        deadlineMs: Date.now() + 1_000,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ state: 'DISABLED_PERMISSION', prepared: null });
    expect(embed).not.toHaveBeenCalled();
  });

  it('returns a generation-bound vector only while profile and QUERY grant remain exact', async () => {
    const grant = grantQuery();
    const signal = new AbortController().signal;
    dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: 'user-1',
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: profile.profileId,
        profileGeneration: profile.generation,
        modelRole: 'EMBEDDING',
        modelPurpose: 'EMBEDDING_INDEX',
        destinationFingerprint: modelDestinationFingerprint(profile.destination),
      }),
    });
    const prepared = await stage().prepare({
      queryText: 'real user query',
      deadlineMs: Date.now() + 1_000,
      signal,
    });
    expect(prepared).toMatchObject({
      state: 'USED',
      prepared: {
        admission,
        queryPermissionId: grant.permissionId,
        queryPermissionGeneration: grant.generation,
      },
    });
    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed.mock.calls[0]?.[0]).toBe('real user query');
    expect(embed.mock.calls[0]?.[1].signal).toBe(signal);
  });

  it('discards a remote result when the exact QUERY grant drifts in flight', async () => {
    const grant = grantQuery();
    embed.mockImplementationOnce(async (_input: string, _options: CognitionModelCallOptions) => {
      dataLifecycle.revokeGrant(grant.permissionId);
      return Float32Array.from([1, 0]);
    });
    await expect(
      stage().prepare({
        queryText: 'real user query',
        deadlineMs: Date.now() + 1_000,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ state: 'DISABLED_STALE', prepared: null });
    expect(embed).toHaveBeenCalledTimes(1);
  });

  it('keeps evaluation query egress separate from the production query grant', async () => {
    grantQuery();
    const input = { queryText: 'bounded evaluation query', deadlineMs: Date.now() + 1_000, signal: new AbortController().signal };
    await expect(stage().prepare({ ...input, purpose: 'EVOLUTION_EVALUATION' })).rejects.toThrow('EVOLUTION_ATTEMPT_REQUIRED');
    const attempt = { beforeSend: vi.fn(), settle: vi.fn() };
    await expect(stage().prepare({ ...input, purpose: 'EVOLUTION_EVALUATION', attempt })).resolves.toEqual({ state: 'DISABLED_PERMISSION', prepared: null });
    expect(embed).not.toHaveBeenCalled();
    const evaluation = grantQuery('EVOLUTION_EVALUATION');
    await expect(stage().prepare({ ...input, purpose: 'EVOLUTION_EVALUATION', attempt })).resolves.toMatchObject({
      state: 'USED',
      prepared: { queryPurpose: 'EVOLUTION_EVALUATION', queryPermissionId: evaluation.permissionId },
    });
    expect(embed).toHaveBeenCalledTimes(1);
  });
});
