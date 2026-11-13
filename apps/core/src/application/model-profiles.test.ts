import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:https';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { SqliteModelProfileRepository } from '../adapters/sqlite/model-profile-repository.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { ModelProfileBackupLimitReached, ModelProfileProtected, UserControl } from '../modules/user-control/user-control.js';
import { canonicalModelDestinationJson } from '../modules/user-control/user-control-contract.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { CognitionJsonModelAdapter } from '../adapters/cognition-model/cognition-json-adapter.js';
import { DistillationConfiguration } from '../modules/cognition/distillation-configuration.js';
import {
  ModelContextCapabilityInsufficient,
  ModelCredentialMissing,
  ModelProfileGenerationConflict,
  ModelProfileService,
  ModelProfileVerificationStale,
} from './model-profiles.js';
import { CognitionModelTransientFailure } from '../modules/cognition/cognition-model-port.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { loopbackHttpsCertificate, loopbackHttpsTransport } from '../test-support/loopback-https.js';

/**
 * P2-02A: the profile state machine through the real service — candidate →
 * verified (generation CAS receipt + capability fingerprint) → active
 * (exactly one per role) — with the adapter speaking to a loopback contract
 * server over real TLS via the injected test transport.
 */

const TEST_CREDENTIAL_SERVICE = 'com.sapilume.test.llm-profile';

interface ContractScript {
  mode: 'valid' | 'malformed' | 'error' | 'slow';
}

function chatCompletion(content: string): Record<string, unknown> {
  return {
    id: 'chatcmpl-contract',
    object: 'chat.completion',
    model: 'qwen3-synthetic',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  };
}

class SmokeContractServer {
  requestCount = 0;
  script: ContractScript = { mode: 'valid' };
  private server: Server | null = null;
  baseUrl = '';

  async start(): Promise<void> {
    this.server = createServer(loopbackHttpsCertificate(), (request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        this.requestCount += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const payload = JSON.parse(body.messages.find((message) => message.role === 'user')?.content ?? '{}') as {
          spans: Array<{ spanId: string; sourceRevisionId: string }>;
        };
        const firstSpan = payload.spans[0];
        const write = (status: number, responseBody: unknown) => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(responseBody));
        };
        if (this.script.mode === 'slow') {
          const timer = setTimeout(() => write(200, chatCompletion('{"interpretations":[]}')), 500);
          if (process.platform === 'win32') response.once('close', () => clearTimeout(timer));
          return;
        }
        if (this.script.mode === 'error') {
          write(500, { error: { message: 'contract failure' } });
          return;
        }
        if (this.script.mode === 'malformed') {
          write(200, chatCompletion('{ "interpretations": [ unfinished'));
          return;
        }
        write(
          200,
          chatCompletion(
            JSON.stringify({
              interpretations: [
                {
                  statement: 'Synthetic smoke statement from the contract server.',
                  type: 'OperationalLearning',
                  targetSpanIds: [firstSpan?.spanId ?? 'missing'],
                  sourceRevisionIds: [firstSpan?.sourceRevisionId ?? 'missing'],
                  applicability: {
                    summary: 'synthetic smoke check',
                    activities: ['smoke-test'],
                    objects: [],
                    toolsTechnologies: [],
                    environments: [],
                    audiences: [],
                  },
                  allowedInfluence: ['RETRIEVAL', 'REASONING'],
                  temporalValidity: { kind: 'STANDING' },
                  assertionStatus: 'AUTO_DERIVED',
                  confidence: 0.9,
                  rationaleSummary: 'synthetic contract response',
                  relations: [],
                },
              ],
            }),
          ),
        );
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      if (process.platform === 'win32') this.server?.once('error', rejectListen);
      this.server?.listen(0, '127.0.0.1', () => {
        this.server?.off('error', rejectListen);
        resolveListen();
      });
    });
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `https://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    if (process.platform === 'win32' && !this.server?.listening) return;
    await new Promise<void>((resolveClose, rejectClose) => {
      this.server?.close((error) => {
        if (process.platform === 'win32' && error !== undefined) rejectClose(error);
        else resolveClose();
      });
      if (process.platform === 'win32') this.server?.closeAllConnections();
    });
  }
}

describe('ModelProfileService smoke/activation state machine (F1-04)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  let dataLifecycle: DataLifecycle;
  let credentials: InMemorySecureCredentialStore;
  let distillation: DistillationConfiguration;
  let service: ModelProfileService;
  let server: SmokeContractServer;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-f104-profiles-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db), new SqliteModelProfileRepository(db));
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
    const configurationStore = new SqliteConfigurationRepository(db);
    distillation = new DistillationConfiguration({
      configurationStore,
      activeModelBudgets: () => {
        const active = userControl.listCognitionModelProfiles().find((profile) => profile.state === 'active');
        return active === undefined || active.limits.kind !== 'LLM'
          ? null
          : {
              inputBudgetTokens: active.limits.inputBudgetTokens,
              outputBudgetTokens: active.limits.outputBudgetTokens,
            };
      },
    });
    credentials = new InMemorySecureCredentialStore();
    service = new ModelProfileService({
      userControl,
      dataLifecycle,
      credentials,
      credentialServiceFor: () => TEST_CREDENTIAL_SERVICE,
      credentialAccountFor: (_role, profileId) => `llm-test-${profileId}`,
      distillationReserves: () => distillation.effectiveReserves(),
      cognitionAdapterFactory: (input) =>
        new CognitionJsonModelAdapter({
          ...input,
          transport: loopbackHttpsTransport(),
        }),
      embeddingAdapterFactory: () => ({
        embed: async () => {
          const vector = new Float32Array(1_536);
          vector[0] = 1;
          return vector;
        },
      }),
      rerankerAdapterFactory: () => ({
        rerank: async ({ candidates }) => candidates.map(({ alias }) => alias).reverse(),
      }),
      transact: <T>(operation: () => T): T => db.transaction(operation),
      onEvidenceAnswerAvailabilityChanged: () => {},
    });
    server = new SmokeContractServer();
    await server.start();
  });

  afterEach(async () => {
    if (process.platform === 'win32') {
      const failures: unknown[] = [];
      for (const cleanup of [() => server?.stop(), () => db?.close(), () => rmSync(dir, { recursive: true, force: true })]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'model profile fixture cleanup failed');
      return;
    }
    await server.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const currentModelProfile = (role: 'LLM' | 'EMBEDDING' | 'RERANKER') => {
    const profiles = service.modelRoleProfiles(role);
    return profiles.active ?? profiles.backups[0] ?? null;
  };

  async function createCandidate(
    endpointUrl: string,
    overrides: Partial<{
      modelId: string;
      inputBudgetTokens: number;
      outputBudgetTokens: number;
      timeoutMs: number;
      withCredential: boolean;
    }> = {},
  ) {
    return service.saveModelProfile({
      role: 'LLM',
      endpointUrl,
      modelId: overrides.modelId ?? 'qwen3-synthetic',
      credential: overrides.withCredential === true ? { action: 'set', secret: 'sk-synthetic-smoke-secret' } : { action: 'clear' },
      limits: {
        kind: 'LLM',
        inputBudgetTokens: overrides.inputBudgetTokens ?? 4096,
        outputBudgetTokens: overrides.outputBudgetTokens ?? 1024,
        timeoutMs: overrides.timeoutMs ?? 30_000,
      },
    });
  }

  it('persists protocol selection and editing it invalidates the verified generation', async () => {
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    const verified = await service.smokeModelProfile({ role: 'LLM', profileId: candidate.profileId });
    const edit = {
      role: 'LLM' as const,
      profileId: candidate.profileId,
      expectedGeneration: candidate.generation,
      endpointUrl: `${server.baseUrl}/v1/messages`,
      modelId: candidate.modelId,
      adapterKind: 'ANTHROPIC_MESSAGES' as const,
      credential: { action: 'keep' as const },
      limits: { kind: 'LLM' as const, inputBudgetTokens: 8192, outputBudgetTokens: 2048, timeoutMs: 30000, structuredOutput: 'json_object' as const },
    };
    const edited = await service.saveModelProfile(edit);
    expect(edited).toMatchObject({ adapterKind: 'ANTHROPIC_MESSAGES', generation: 2, state: 'candidate', capabilityFingerprint: null, limits: edit.limits });
    expect(currentModelProfile('LLM')).toMatchObject({ adapterKind: 'ANTHROPIC_MESSAGES', generation: 2 });
    await expect(service.activateModelProfile({ role: 'LLM', profileId: verified.profileId, expectedGeneration: verified.generation })).rejects.toThrow();
    const next = await service.saveModelProfile({
      role: 'LLM',
      profileId: edited.profileId,
      expectedGeneration: edited.generation,
      endpointUrl: edit.endpointUrl,
      modelId: edit.modelId,
      credential: { action: 'keep' },
      limits: { kind: 'LLM', inputBudgetTokens: 9000, outputBudgetTokens: 2048, timeoutMs: 30000 },
    });
    expect(next).toMatchObject({ adapterKind: 'ANTHROPIC_MESSAGES', generation: 3, limits: { structuredOutput: 'json_object', inputBudgetTokens: 9000 } });
  });

  it('walks candidate → verified → active: smoke writes a same-generation receipt, activation CASes exactly one', async () => {
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    expect(candidate.state).toBe('candidate');
    expect(candidate.generation).toBe(1);

    const verified = await service.smokeModelProfile({ role: 'LLM', profileId: candidate.profileId });
    expect(verified.state).toBe('verified');
    expect(verified.generation).toBe(1);
    expect(verified.verifiedAtMs).toEqual(expect.any(Number));
    expect(verified.capabilityFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    const capabilityBytes =
      `{"adapterKind":"OPENAI_COMPATIBLE","destination":${JSON.stringify(
        canonicalModelDestinationJson(verified.destination),
      )},"limits":{"inputBudgetTokens":4096,"kind":"LLM",` + `"outputBudgetTokens":1024,"timeoutMs":30000},"modelId":"qwen3-synthetic"}`;
    expect(verified.capabilityFingerprint).toBe(`sha256:${createHash('sha256').update(capabilityBytes, 'utf8').digest('hex')}`);
    expect(currentModelProfile('LLM')).toMatchObject({
      role: 'LLM',
      profileId: candidate.profileId,
      state: 'verified',
      generation: 1,
    });

    const activated = await service.activateModelProfile({
      role: 'LLM',
      profileId: candidate.profileId,
      expectedGeneration: 1,
    });
    expect(activated.state).toBe('active');
    expect(activated.generation).toBe(1);
    // An active profile without an exact remote grant reports it honestly.
    expect(activated.remoteProcessingGrants).toEqual([]);

    // Exactly one active survives a second walk.
    const second = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ role: 'LLM', profileId: second.profileId });
    const secondActive = await service.activateModelProfile({
      role: 'LLM',
      profileId: second.profileId,
      expectedGeneration: 1,
    });
    expect(secondActive.state).toBe('active');
    const stored = userControl.listCognitionModelProfiles();
    expect(stored.filter((profile) => profile.state === 'active')).toHaveLength(1);
    expect(stored.find((profile) => profile.profileId === candidate.profileId)?.state).toBe('retired');
  });

  it('rejects activation without a same-generation smoke receipt and keeps any old active', async () => {
    const first = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ role: 'LLM', profileId: first.profileId });
    await service.activateModelProfile({ role: 'LLM', profileId: first.profileId, expectedGeneration: 1 });

    const second = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await expect(service.activateModelProfile({ role: 'LLM', profileId: second.profileId, expectedGeneration: 1 })).rejects.toBeInstanceOf(
      ModelProfileVerificationStale,
    );
    expect(userControl.listCognitionModelProfiles().find((profile) => profile.state === 'active')?.profileId).toBe(first.profileId);
  });

  it('keeps active A visible while B is prepared, bounds backups, and retires only an exact unprotected backup', async () => {
    const a = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ role: 'LLM', profileId: a.profileId });
    await service.activateModelProfile({ role: 'LLM', profileId: a.profileId, expectedGeneration: 1 });
    const b = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    const c = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    const roles = service.modelRoleProfiles('LLM');
    expect(roles.active?.profileId).toBe(a.profileId);
    expect(roles.backups.map((profile) => profile.profileId)).toEqual(expect.arrayContaining([b.profileId, c.profileId]));
    expect(service.modelProfileById('LLM', b.profileId).state).toBe('candidate');
    await expect(createCandidate(`${server.baseUrl}/v1/chat/completions`)).rejects.toBeInstanceOf(ModelProfileBackupLimitReached);
    await service.removeBackup({ role: 'LLM', profileId: b.profileId, expectedGeneration: 1 });
    expect(service.modelRoleProfiles('LLM').backups.map((profile) => profile.profileId)).toEqual([c.profileId]);
    expect(userControl.llmRoleActivation()).toMatchObject({
      origin: 'MANUAL',
      manualBaseProfileId: a.profileId,
      manualBaseGeneration: 1,
      revision: 1,
    });
    const edited = await service.saveModelProfile({
      role: 'LLM',
      profileId: a.profileId,
      expectedGeneration: 1,
      endpointUrl: `${server.baseUrl}/v1/chat/completions`,
      modelId: 'manual-edited',
      credential: { action: 'keep' },
      limits: { kind: 'LLM', inputBudgetTokens: 4096, outputBudgetTokens: 1024, timeoutMs: 30_000 },
    });
    expect(userControl.llmRoleActivation()).toMatchObject({
      origin: 'MANUAL',
      manualBaseProfileId: a.profileId,
      manualBaseGeneration: 1,
      revision: 2,
    });
    await expect(service.removeBackup({ role: 'LLM', profileId: a.profileId, expectedGeneration: edited.generation })).rejects.toBeInstanceOf(
      ModelProfileProtected,
    );
  });

  it('treats an explicit selection of the currently EV-active B as a manual override', async () => {
    const a = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ role: 'LLM', profileId: a.profileId });
    await service.activateModelProfile({ role: 'LLM', profileId: a.profileId, expectedGeneration: 1 });
    const b = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ role: 'LLM', profileId: b.profileId });
    expect(
      new SqliteModelProfileRepository(db).activateProfile({
        profileId: b.profileId,
        expectedGeneration: 1,
        origin: 'EVOLUTION',
        activationId: 'approved-b',
      }),
    ).toBe(true);
    expect(userControl.llmRoleActivation()).toMatchObject({ origin: 'EVOLUTION', manualBaseProfileId: a.profileId, revision: 2 });
    await service.activateModelProfile({ role: 'LLM', profileId: b.profileId, expectedGeneration: 1 });
    expect(userControl.llmRoleActivation()).toMatchObject({ origin: 'MANUAL', manualBaseProfileId: b.profileId, revision: 3 });
  });

  it('keeps A active when the repository activation CAS rejects stale B', async () => {
    const a = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ role: 'LLM', profileId: a.profileId });
    await service.activateModelProfile({ role: 'LLM', profileId: a.profileId, expectedGeneration: 1 });
    const b = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ role: 'LLM', profileId: b.profileId });
    expect(new SqliteModelProfileRepository(db).activateProfile({ profileId: b.profileId, expectedGeneration: 2, origin: 'MANUAL' })).toBe(false);
    expect(service.modelRoleProfiles('LLM').active?.profileId).toBe(a.profileId);
    expect(userControl.llmRoleActivation().revision).toBe(1);
  });

  it('invalidates the smoke receipt when the candidate changes: edit bumps generation and returns to unverified', async () => {
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ role: 'LLM', profileId: candidate.profileId });

    const edited = await service.saveModelProfile({
      role: 'LLM',
      profileId: candidate.profileId,
      expectedGeneration: candidate.generation,
      endpointUrl: `${server.baseUrl}/v1/chat/completions`,
      modelId: 'qwen3-edited',
      credential: { action: 'keep' },
      limits: { kind: 'LLM', inputBudgetTokens: 4096, outputBudgetTokens: 1024, timeoutMs: 30_000 },
    });
    expect(edited.state).toBe('candidate');
    expect(edited.generation).toBe(2);
    // The proven capability fingerprint never survives an edit (P2-02A m2).
    expect(edited.capabilityFingerprint).toBeNull();

    await expect(service.activateModelProfile({ role: 'LLM', profileId: candidate.profileId, expectedGeneration: 1 })).rejects.toBeInstanceOf(
      ModelProfileGenerationConflict,
    );
    await expect(service.activateModelProfile({ role: 'LLM', profileId: candidate.profileId, expectedGeneration: 2 })).rejects.toBeInstanceOf(
      ModelProfileVerificationStale,
    );
    expect(userControl.listCognitionModelProfiles().every((p) => p.state !== 'active')).toBe(true);
  });

  it('keeps the old active when activation fails the AUTO capability floor', async () => {
    const first = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ role: 'LLM', profileId: first.profileId });
    await service.activateModelProfile({ role: 'LLM', profileId: first.profileId, expectedGeneration: 1 });

    // 3000 declared input − 1024 system reserve − 2048 output reserve < 512.
    const weak = await createCandidate(`${server.baseUrl}/v1/chat/completions`, {
      inputBudgetTokens: 3000,
    });
    await service.smokeModelProfile({ role: 'LLM', profileId: weak.profileId });
    await expect(service.activateModelProfile({ role: 'LLM', profileId: weak.profileId, expectedGeneration: 1 })).rejects.toBeInstanceOf(
      ModelContextCapabilityInsufficient,
    );
    expect(userControl.listCognitionModelProfiles().find((profile) => profile.state === 'active')?.profileId).toBe(first.profileId);
  });

  it('activation consumes the configured distillation reserves, not fixed defaults (F1-06)', async () => {
    // 4096 declared input passes under the AUTO reserves (4096−1024−2048=1024).
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`, {
      inputBudgetTokens: 4096,
    });
    await service.smokeModelProfile({ role: 'LLM', profileId: candidate.profileId });
    // A manual system reserve of 3072 leaves 4096−3072−2048 < 512.
    distillation.configure('distillation.system_reserve_tokens', 3072, 0);
    await expect(service.activateModelProfile({ role: 'LLM', profileId: candidate.profileId, expectedGeneration: 1 })).rejects.toBeInstanceOf(
      ModelContextCapabilityInsufficient,
    );
    // Back under AUTO the same profile activates.
    distillation.reset('distillation.system_reserve_tokens', 1);
    await service.activateModelProfile({ role: 'LLM', profileId: candidate.profileId, expectedGeneration: 1 });
    expect(userControl.listCognitionModelProfiles().find((profile) => profile.state === 'active')?.profileId).toBe(candidate.profileId);
  });

  it('keeps the profile a candidate after a failed smoke and reports the transient failure honestly', async () => {
    server.script = { mode: 'error' };
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await expect(service.smokeModelProfile({ role: 'LLM', profileId: candidate.profileId })).rejects.toBeInstanceOf(CognitionModelTransientFailure);
    const stored = userControl.listCognitionModelProfiles().find((profile) => profile.profileId === candidate.profileId);
    expect(stored?.state).toBe('candidate');
    expect(server.requestCount).toBe(3);
  });

  it('consumes the profile timeout for every smoke call', async () => {
    server.script = { mode: 'slow' };
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`, {
      timeoutMs: 1_000,
    });
    await expect(service.smokeModelProfile({ role: 'LLM', profileId: candidate.profileId })).rejects.toBeInstanceOf(CognitionModelTransientFailure);
    expect(userControl.listCognitionModelProfiles().find((profile) => profile.profileId === candidate.profileId)?.state).toBe('candidate');
  });

  it('makes timeout a generation-bound profile capability instead of a global second owner', async () => {
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    const verified = await service.smokeModelProfile({ role: 'LLM', profileId: candidate.profileId });
    expect(verified).toMatchObject({ state: 'verified', generation: 1 });

    const edited = await service.saveModelProfile({
      role: 'LLM',
      profileId: candidate.profileId,
      expectedGeneration: candidate.generation,
      endpointUrl: candidate.endpointUrl,
      modelId: candidate.modelId,
      credential: { action: 'keep' },
      limits: {
        kind: 'LLM',
        inputBudgetTokens: candidate.limits.kind === 'LLM' ? candidate.limits.inputBudgetTokens : 0,
        outputBudgetTokens: candidate.limits.kind === 'LLM' ? candidate.limits.outputBudgetTokens : 0,
        timeoutMs: 45_000,
      },
    });
    expect(edited).toMatchObject({
      state: 'candidate',
      generation: 2,
      limits: expect.objectContaining({ timeoutMs: 45_000 }),
      capabilityFingerprint: null,
    });
    const reverified = await service.smokeModelProfile({
      role: 'LLM',
      profileId: edited.profileId,
      expectedGeneration: edited.generation,
    });
    expect(reverified.capabilityFingerprint).not.toBe(verified.capabilityFingerprint);
  });

  it('sends the stored credential through the adapter and fails when the store lost it', async () => {
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`, {
      withCredential: true,
    });
    const verified = await service.smokeModelProfile({ role: 'LLM', profileId: candidate.profileId });
    expect(verified.state).toBe('verified');

    await credentials.delete(TEST_CREDENTIAL_SERVICE, `llm-test-${candidate.profileId}`);
    await expect(service.smokeModelProfile({ role: 'LLM', profileId: candidate.profileId })).rejects.toBeInstanceOf(ModelCredentialMissing);
  });

  it('shows exact evaluation and production preauthorization on verified profiles', async () => {
    const remote = await createCandidate('https://models.example.com/v1/chat/completions');
    userControl.markCognitionModelProfileVerified({
      profileId: remote.profileId,
      expectedGeneration: remote.generation,
      smokedAtMs: Date.now(),
      capabilityFingerprint: `sha256:${'0'.repeat(64)}`,
    });
    const verified = currentModelProfile('LLM');
    if (verified === null) throw new Error('verified profile missing');
    expect(verified.remoteProcessingGrants).toEqual([]);
    const userId = userControl.getState().userId;
    for (const purpose of ['EVOLUTION_EVALUATION', 'COGNITION_INTERPRETATION', 'JUDGMENT_REVIEW']) {
      dataLifecycle.grantUse({
        useKind: 'MODEL_PROCESSING',
        userId,
        scope: exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: remote.profileId,
          profileGeneration: remote.generation,
          modelRole: 'LLM',
          modelPurpose: purpose,
          destinationFingerprint: verified.destinationFingerprint,
        }),
      });
    }
    const grantsRead = vi.spyOn(dataLifecycle, 'listCurrentGrantedGrants');
    expect(currentModelProfile('LLM')?.remoteProcessingGrants).toEqual(['COGNITION_INTERPRETATION', 'JUDGMENT_REVIEW', 'EVOLUTION_EVALUATION']);
    expect(grantsRead).toHaveBeenCalledExactlyOnceWith('MODEL_PROCESSING', userId);
    grantsRead.mockRestore();
  });

  it('reads one current grant set for two profiles and reflects revocation on the next role query', async () => {
    const a = await createCandidate('https://models.example.com/v1/chat/completions');
    const b = await createCandidate('https://backup.example.com/v1/chat/completions');
    for (const profile of [a, b])
      userControl.markCognitionModelProfileVerified({
        profileId: profile.profileId,
        expectedGeneration: profile.generation,
        smokedAtMs: Date.now(),
        capabilityFingerprint: `sha256:${'0'.repeat(64)}`,
      });
    const userId = userControl.getState().userId;
    const grantA = dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: a.profileId,
        profileGeneration: a.generation,
        modelRole: 'LLM',
        modelPurpose: 'EVOLUTION_EVALUATION',
        destinationFingerprint: a.destinationFingerprint,
      }),
    });
    dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: b.profileId,
        profileGeneration: b.generation,
        modelRole: 'LLM',
        modelPurpose: 'COGNITION_INTERPRETATION',
        destinationFingerprint: b.destinationFingerprint,
      }),
    });
    const reads = vi.spyOn(dataLifecycle, 'listCurrentGrantedGrants');
    try {
      const before = service.modelRoleProfiles('LLM');
      expect(before.backups.find((profile) => profile.profileId === a.profileId)?.remoteProcessingGrants).toEqual(['EVOLUTION_EVALUATION']);
      expect(before.backups.find((profile) => profile.profileId === b.profileId)?.remoteProcessingGrants).toEqual(['COGNITION_INTERPRETATION']);
      expect(reads).toHaveBeenCalledExactlyOnceWith('MODEL_PROCESSING', userId);
      dataLifecycle.revokeGrant(grantA.permissionId);
      reads.mockClear();
      const after = service.modelRoleProfiles('LLM');
      expect(after.backups.find((profile) => profile.profileId === a.profileId)?.remoteProcessingGrants).toEqual([]);
      expect(after.backups.find((profile) => profile.profileId === b.profileId)?.remoteProcessingGrants).toEqual(['COGNITION_INTERPRETATION']);
      expect(reads).toHaveBeenCalledExactlyOnceWith('MODEL_PROCESSING', userId);
    } finally {
      reads.mockRestore();
    }
  });

  it('reports the REMOTE grant hint from the real scoped eligibility truth', async () => {
    const remote = await createCandidate('https://models.example.com/v1/chat/completions');
    // No wire call happens for the hint: mark the profile verified directly
    // through the owner command, then activate without any grant.
    userControl.markCognitionModelProfileVerified({
      profileId: remote.profileId,
      expectedGeneration: 1,
      smokedAtMs: Date.now(),
      capabilityFingerprint: 'sha256:' + '0'.repeat(64),
    });
    const activated = await service.activateModelProfile({
      role: 'LLM',
      profileId: remote.profileId,
      expectedGeneration: 1,
    });
    expect(activated.state).toBe('active');
    expect(activated.remoteProcessingGrants).toEqual([]);

    const userId = userControl.getState().userId;
    dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: remote.profileId,
        profileGeneration: 1,
        modelRole: 'LLM',
        modelPurpose: 'COGNITION_INTERPRETATION',
        destinationFingerprint: activated.destinationFingerprint,
      }),
    });
    const hinted = currentModelProfile('LLM');
    expect(hinted?.state).toBe('active');
    expect(hinted?.remoteProcessingGrants).toEqual(['COGNITION_INTERPRETATION']);
    // Editing the profile bumps the generation; the old grant stops matching.
    await service.saveModelProfile({
      role: 'LLM',
      profileId: remote.profileId,
      expectedGeneration: remote.generation,
      endpointUrl: 'https://models.example.com/v1/chat/completions',
      modelId: 'qwen3-edited',
      credential: { action: 'keep' },
      limits: { kind: 'LLM', inputBudgetTokens: 4096, outputBudgetTokens: 1024, timeoutMs: 30_000 },
    });
    expect(currentModelProfile('LLM')?.remoteProcessingGrants).toBeNull();
    const edited = currentModelProfile('LLM')!;
    const eligibility = dataLifecycle.checkEligibility({
      useKind: 'MODEL_PROCESSING',
      userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: remote.profileId,
        profileGeneration: 2,
        modelRole: 'LLM',
        modelPurpose: 'COGNITION_INTERPRETATION',
        destinationFingerprint: edited.destinationFingerprint,
      }),
    });
    expect(eligibility.eligible).toBe(false);
  });

  it('keeps Embedding and Reranker profiles independently verified, active and granted', async () => {
    const savingEmbedding = service.saveModelProfile({
      role: 'EMBEDDING',
      endpointUrl: 'https://models.example.com/v1/embeddings',
      modelId: 'embed-synthetic',
      credential: { action: 'clear' },
      limits: { kind: 'EMBEDDING', dimension: 1536, timeoutMs: 30_000 },
    });
    await expect(savingEmbedding).resolves.toMatchObject({ profileId: expect.any(String) });
    const embedding = await savingEmbedding;
    expect(currentModelProfile('EMBEDDING')).toMatchObject({
      profileId: embedding.profileId,
      limits: { kind: 'EMBEDDING', dimension: 1536 },
    });
    const verified = await service.smokeModelProfile({ role: 'EMBEDDING', profileId: embedding.profileId });
    const active = await service.activateModelProfile({
      role: 'EMBEDDING',
      profileId: verified.profileId,
      expectedGeneration: verified.generation,
    });
    expect(active.remoteProcessingGrants).toEqual([]);
    dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: userControl.getState().userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: active.profileId,
        profileGeneration: active.generation,
        modelRole: 'EMBEDDING',
        modelPurpose: 'EMBEDDING_INDEX',
        destinationFingerprint: active.destinationFingerprint,
      }),
    });
    expect(currentModelProfile('EMBEDDING')?.remoteProcessingGrants).toEqual(['EMBEDDING_INDEX']);
    dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: userControl.getState().userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: active.profileId,
        profileGeneration: active.generation,
        modelRole: 'EMBEDDING',
        modelPurpose: 'EMBEDDING_QUERY',
        destinationFingerprint: active.destinationFingerprint,
      }),
    });
    expect(currentModelProfile('EMBEDDING')?.remoteProcessingGrants).toEqual(['EMBEDDING_INDEX', 'EMBEDDING_QUERY']);
    const reranker = await service.saveModelProfile({
      role: 'RERANKER',
      endpointUrl: 'https://models.example.com/v1/rerank',
      modelId: 'rerank-synthetic',
      credential: { action: 'clear' },
      limits: { kind: 'RERANKER', candidateLimit: 48, timeoutMs: 1_000 },
    });
    const rerankerVerified = await service.smokeModelProfile({ role: 'RERANKER', profileId: reranker.profileId });
    const rerankerActive = await service.activateModelProfile({
      role: 'RERANKER',
      profileId: rerankerVerified.profileId,
      expectedGeneration: rerankerVerified.generation,
    });
    expect(rerankerActive.remoteProcessingGrants).toEqual([]);
    dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: userControl.getState().userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: rerankerActive.profileId,
        profileGeneration: rerankerActive.generation,
        modelRole: 'RERANKER',
        modelPurpose: 'RERANK',
        destinationFingerprint: rerankerActive.destinationFingerprint,
      }),
    });
    expect(currentModelProfile('RERANKER')).toMatchObject({
      state: 'active',
      limits: { kind: 'RERANKER', candidateLimit: 48 },
      remoteProcessingGrants: ['RERANK'],
    });
    expect(userControl.listCognitionModelProfiles()).toHaveLength(2);
  });
});
