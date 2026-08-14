import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelProfileService } from '../../application/model-profiles.js';
import { ModelCredentialCleanup } from '../../application/model-credential-cleanup.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteModelProfileRepository } from './model-profile-repository.js';
import { SqliteUserControlRepository } from './user-control-repository.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

class FaultCredentialStore implements SecureCredentialStore {
  readonly values = new Map<string, string>();
  failDeleteAccount: string | null = null;
  private key(service: string, account: string): string { return `${service}\u0000${account}`; }
  read(service: string, account: string): Promise<string | null> {
    return Promise.resolve(this.values.get(this.key(service, account)) ?? null);
  }
  create(service: string, account: string, secret: string): Promise<void> {
    this.values.set(this.key(service, account), secret);
    return Promise.resolve();
  }
  delete(service: string, account: string): Promise<void> {
    if (account === this.failDeleteAccount) return Promise.reject(new Error('synthetic cleanup failure'));
    this.values.delete(this.key(service, account));
    return Promise.resolve();
  }
}

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('global model credential switch', () => {
  it('commits a versioned new account and records failed old-account cleanup without losing either combination', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-credential-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    const modelProfileRepository = new SqliteModelProfileRepository(database);
    const userControl = new UserControl(
      new SqliteUserControlRepository(database),
      modelProfileRepository,
    );
    userControl.getState();
    const credentials = new FaultCredentialStore();
    const service = new ModelProfileService({
      userControl,
      dataLifecycle: { checkEligibility: () => ({ eligible: false, generation: 0, matchedPermissionIds: [], profileFingerprint: null }) },
      credentials,
      credentialService: 'test.model',
      credentialAccountFor: (profileId, versionId) => `llm-${profileId}-${versionId}`,
      modelTimeoutMs: () => 100,
      distillationReserves: () => ({ systemReserveTokens: 1, outputReserveTokens: 1 }),
      adapterFactory: () => { throw new Error('not used'); },
    });
    const first = await service.saveModelProfile({
      role: 'LLM',
      endpointUrl: 'https://models.example.com/v1/chat/completions',
      modelId: 'model-a',
      credential: { action: 'set', secret: 'old-secret' },
      inputBudgetTokens: 8_192,
      outputBudgetTokens: 1_024,
    });
    const oldRef = userControl.listCognitionModelProfiles()[0]!.credentialRef!;
    credentials.failDeleteAccount = oldRef;

    const second = await service.saveModelProfile({
      role: 'LLM',
      profileId: first.profileId,
      endpointUrl: 'https://models.example.com/v1/chat/completions',
      modelId: 'model-b',
      credential: { action: 'set', secret: 'new-secret' },
      inputBudgetTokens: 8_192,
      outputBudgetTokens: 1_024,
    });
    const newRef = userControl.listCognitionModelProfiles()[0]!.credentialRef!;

    expect(second.generation).toBe(2);
    expect(newRef).not.toBe(oldRef);
    expect(await credentials.read('test.model', oldRef)).toBe('old-secret');
    expect(await credentials.read('test.model', newRef)).toBe('new-secret');
    expect(database.get(
      `SELECT account, status FROM uc_credential_cleanup_operations`,
    )).toEqual({ account: oldRef, status: 'PENDING' });

    const cleanup = new ModelCredentialCleanup({
      repository: modelProfileRepository,
      credentials,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 10,
      onTerminalFailure: () => { throw new Error('cleanup must not fail terminally'); },
    });
    const abandoned = cleanup.claimDue(Date.now(), 1)[0]!;
    expect(cleanup.recoverExpiredClaims(abandoned.leaseUntilMs + 1)).toBe(1);
    credentials.failDeleteAccount = null;
    const recovered = cleanup.claimDue(abandoned.leaseUntilMs + 1, 1)[0]!;
    await cleanup.executeClaim(recovered, new AbortController().signal);

    expect(await credentials.read('test.model', oldRef)).toBeNull();
    expect(await credentials.read('test.model', newRef)).toBe('new-secret');
    expect(database.get(
      `SELECT status, claim_token, lease_until_ms FROM uc_credential_cleanup_operations`,
    )).toEqual({ status: 'COMPLETED', claim_token: null, lease_until_ms: null });
  });
});
