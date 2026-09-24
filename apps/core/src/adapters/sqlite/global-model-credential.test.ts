import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelCredentialCleanup } from '../../application/model-credential-cleanup.js';
import { ModelProfileGenerationConflict, ModelProfileService } from '../../application/model-profiles.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteModelProfileRepository } from './model-profile-repository.js';
import { SqliteUserControlRepository } from './user-control-repository.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

class FaultCredentialStore implements SecureCredentialStore {
  readonly values = new Map<string, string>();
  failDeleteAccount: string | null = null;
  private nextCreateBarrier: { started: () => void; release: Promise<void> } | null = null;
  private key(service: string, account: string): string {
    return `${service}\u0000${account}`;
  }
  read(service: string, account: string): Promise<string | null> {
    return Promise.resolve(this.values.get(this.key(service, account)) ?? null);
  }
  async create(service: string, account: string, secret: string): Promise<void> {
    this.values.set(this.key(service, account), secret);
    const barrier = this.nextCreateBarrier;
    this.nextCreateBarrier = null;
    if (barrier !== null) {
      barrier.started();
      await barrier.release;
    }
  }
  delete(service: string, account: string): Promise<void> {
    if (account === this.failDeleteAccount) return Promise.reject(new Error('synthetic cleanup failure'));
    this.values.delete(this.key(service, account));
    return Promise.resolve();
  }

  blockNextCreate(): { started: Promise<void>; release: () => void } {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.nextCreateBarrier = { started: markStarted, release: releasePromise };
    return { started, release };
  }
}

function setupHarness(): {
  database: SqliteDatabase;
  userControl: UserControl;
  credentials: FaultCredentialStore;
  service: ModelProfileService;
} {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-credential-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  const userControl = new UserControl(new SqliteUserControlRepository(database), new SqliteModelProfileRepository(database));
  userControl.getState();
  const credentials = new FaultCredentialStore();
  const service = new ModelProfileService({
    userControl,
    dataLifecycle: { checkEligibility: () => ({ eligible: false, generation: 0, matchedGrants: [] }), listCurrentGrantedGrants: () => [] },
    credentials,
    credentialServiceFor: () => 'test.model',
    credentialAccountFor: (_role, profileId, versionId) => `llm-${profileId}-${versionId}`,
    distillationReserves: () => ({ systemReserveTokens: 1, outputReserveTokens: 1 }),
    cognitionAdapterFactory: () => {
      throw new Error('not used');
    },
    embeddingAdapterFactory: () => {
      throw new Error('not used');
    },
    rerankerAdapterFactory: () => {
      throw new Error('not used');
    },
    transact: <T>(operation: () => T): T => database.transaction(operation),
    onEvidenceAnswerAvailabilityChanged: () => {},
  });
  return { database, userControl, credentials, service };
}

afterEach(() => {
  runAllCleanups('global model credential fixture cleanup failed', [
    ...databases
      .splice(0)
      .reverse()
      .map((database) => () => database.close()),
    ...directories
      .splice(0)
      .reverse()
      .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
  ]);
});

describe('global model credential switch', () => {
  it('commits a versioned new account and records failed old-account cleanup without losing either combination', async () => {
    const { database, userControl, credentials, service } = setupHarness();
    const modelProfileRepository = new SqliteModelProfileRepository(database);
    const first = await service.saveModelProfile({
      role: 'LLM',
      endpointUrl: 'https://models.example.com/v1/chat/completions',
      modelId: 'model-a',
      credential: { action: 'set', secret: 'old-secret' },
      limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 30_000 },
    });
    const oldRef = userControl.listCognitionModelProfiles()[0]!.credentialRef!;
    credentials.failDeleteAccount = oldRef;

    const second = await service.saveModelProfile({
      role: 'LLM',
      profileId: first.profileId,
      expectedGeneration: first.generation,
      endpointUrl: 'https://models.example.com/v1/chat/completions',
      modelId: 'model-b',
      credential: { action: 'set', secret: 'new-secret' },
      limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 30_000 },
    });
    const newRef = userControl.listCognitionModelProfiles()[0]!.credentialRef!;

    expect(second.generation).toBe(2);
    expect(newRef).not.toBe(oldRef);
    expect(await credentials.read('test.model', oldRef)).toBe('old-secret');
    expect(await credentials.read('test.model', newRef)).toBe('new-secret');
    expect(database.get(`SELECT account, status FROM uc_credential_cleanup_operations`)).toEqual({
      account: oldRef,
      status: 'PENDING',
    });

    const cleanup = new ModelCredentialCleanup({
      repository: modelProfileRepository,
      credentials,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 10,
      onTerminalFailure: () => {
        throw new Error('cleanup must not fail terminally');
      },
    });
    const abandoned = cleanup.claimDue(Date.now(), 1)[0]!;
    expect(cleanup.recoverExpiredClaims(abandoned.leaseUntilMs + 1)).toBe(1);
    credentials.failDeleteAccount = null;
    const recovered = cleanup.claimDue(abandoned.leaseUntilMs + 1, 1)[0]!;
    await cleanup.executeClaim(recovered, new AbortController().signal);

    expect(await credentials.read('test.model', oldRef)).toBeNull();
    expect(await credentials.read('test.model', newRef)).toBe('new-secret');
    expect(database.get(`SELECT status, claim_token, lease_until_ms FROM uc_credential_cleanup_operations`)).toEqual({
      status: 'COMPLETED',
      claim_token: null,
      lease_until_ms: null,
    });
  });

  it('allows one winner for set/set, set/keep, keep/set and clear/set interleavings', async () => {
    const { database, userControl, credentials, service } = setupHarness();
    const createProfile = (suffix: string) =>
      service.saveModelProfile({
        role: 'LLM' as const,
        endpointUrl: 'https://models.example.com/v1/chat/completions',
        modelId: `initial-${suffix}`,
        credential: { action: 'set' as const, secret: `old-${suffix}` },
        limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 30_000 },
      });
    const edit = (profileId: string, modelId: string, credential: { action: 'keep' } | { action: 'clear' } | { action: 'set'; secret: string }) =>
      service.saveModelProfile({
        role: 'LLM',
        profileId,
        expectedGeneration: 1,
        endpointUrl: 'https://models.example.com/v1/chat/completions',
        modelId,
        credential,
        limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 30_000 },
      });

    for (const winnerAction of [{ action: 'set', secret: 'winner-set-set' } as const, { action: 'keep' } as const, { action: 'clear' } as const]) {
      const profile = await createProfile(winnerAction.action);
      const barrier = credentials.blockNextCreate();
      const staleSet = edit(profile.profileId, 'blocked-set', {
        action: 'set',
        secret: `blocked-${winnerAction.action}`,
      });
      void staleSet.catch(() => undefined);
      let winner!: Awaited<ReturnType<typeof edit>>;
      try {
        await barrier.started;
        winner = await edit(profile.profileId, `winner-${winnerAction.action}`, winnerAction);
      } finally {
        barrier.release();
        await staleSet.catch(() => undefined);
      }
      await expect(staleSet).rejects.toBeInstanceOf(ModelProfileGenerationConflict);

      const stored = userControl.listCognitionModelProfiles().find((candidate) => candidate.profileId === profile.profileId)!;
      expect(stored).toMatchObject({ generation: 2, modelId: winner.modelId });
      if (stored.credentialRef === null) {
        expect(stored.credentialFingerprint).toBeNull();
      } else {
        expect(await credentials.read('test.model', stored.credentialRef)).not.toBeNull();
      }
      await service.removeBackup({ role: 'LLM', profileId: profile.profileId, expectedGeneration: stored.generation });
    }

    const profile = await createProfile('keep-set');
    const setWinner = await edit(profile.profileId, 'set-winner', {
      action: 'set',
      secret: 'winner-keep-set',
    });
    await expect(edit(profile.profileId, 'stale-keep', { action: 'keep' })).rejects.toBeInstanceOf(ModelProfileGenerationConflict);
    const stored = userControl.listCognitionModelProfiles().find((candidate) => candidate.profileId === profile.profileId)!;
    expect(stored).toMatchObject({ generation: 2, modelId: setWinner.modelId });
    expect(await credentials.read('test.model', stored.credentialRef!)).toBe('winner-keep-set');
    const currentRefs = userControl.listCognitionModelProfiles().flatMap((candidate) => (candidate.credentialRef === null ? [] : [candidate.credentialRef]));
    expect(credentials.values.size).toBe(currentRefs.length);
    for (const credentialRef of currentRefs) {
      expect(await credentials.read('test.model', credentialRef)).not.toBeNull();
    }
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM uc_credential_cleanup_operations WHERE status = 'PENDING'`)?.count).toBe(0);
  });

  it('cleans every losing reservation in a 64-way same-generation save race', async () => {
    const { database, userControl, credentials, service } = setupHarness();
    const profile = await service.saveModelProfile({
      role: 'LLM',
      endpointUrl: 'https://models.example.com/v1/chat/completions',
      modelId: 'initial',
      credential: { action: 'set', secret: 'old' },
      limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 30_000 },
    });
    const results = await Promise.allSettled(
      Array.from({ length: 64 }, (_, index) =>
        service.saveModelProfile({
          role: 'LLM',
          profileId: profile.profileId,
          expectedGeneration: profile.generation,
          endpointUrl: 'https://models.example.com/v1/chat/completions',
          modelId: `racer-${index}`,
          credential: { action: 'set', secret: `secret-${index}` },
          limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 30_000 },
        }),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected' && result.reason instanceof ModelProfileGenerationConflict)).toHaveLength(63);

    const stored = userControl.listCognitionModelProfiles().find((candidate) => candidate.profileId === profile.profileId)!;
    expect(stored.generation).toBe(2);
    expect(await credentials.read('test.model', stored.credentialRef!)).not.toBeNull();
    expect(credentials.values.size).toBe(1);
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM uc_credential_cleanup_operations WHERE status = 'PENDING'`)?.count).toBe(0);
  });
});
