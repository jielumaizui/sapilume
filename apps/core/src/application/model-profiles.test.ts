import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { SqliteModelProfileRepository } from '../adapters/sqlite/model-profile-repository.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { OpenAiCompatibleCognitionModelAdapter } from '../adapters/cognition-model/openai-compatible-adapter.js';
import { CognitionModelConfiguration } from '../modules/cognition/cognition-model-port.js';
import { CognitionConfiguration } from '../modules/cognition/cognition.js';
import { ContextConfiguration } from '../modules/context/context-configuration.js';
import { DistillationConfiguration } from '../modules/cognition/distillation-configuration.js';
import { ConfigurationCatalog } from './configuration-catalog.js';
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
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  };
}

class SmokeContractServer {
  requestCount = 0;
  script: ContractScript = { mode: 'valid' };
  private server: Server | null = null;
  baseUrl = '';

  async start(): Promise<void> {
    this.server = createServer(
      loopbackHttpsCertificate(),
      (request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        this.requestCount += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const payload = JSON.parse(
          body.messages.find((message) => message.role === 'user')?.content ?? '{}',
        ) as { spans: Array<{ spanId: string; sourceRevisionId: string }> };
        const firstSpan = payload.spans[0];
        const write = (status: number, responseBody: unknown) => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(responseBody));
        };
        if (this.script.mode === 'slow') {
          setTimeout(
            () =>
              write(200, chatCompletion('{"interpretations":[]}')),
            500,
          );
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
                  relation: null,
                },
              ],
            }),
          ),
        );
      });
      },
    );
    await new Promise<void>((resolveListen) => this.server?.listen(0, '127.0.0.1', resolveListen));
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `https://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolveClose) => this.server?.close(() => resolveClose()));
  }
}

describe('ModelProfileService smoke/activation state machine (F1-04)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  let dataLifecycle: DataLifecycle;
  let credentials: InMemorySecureCredentialStore;
  let catalog: ConfigurationCatalog;
  let distillation: DistillationConfiguration;
  let service: ModelProfileService;
  let server: SmokeContractServer;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-f104-profiles-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(
      new SqliteUserControlRepository(db),
      new SqliteModelProfileRepository(db),
    );
    dataLifecycle = new DataLifecycle(
      new SqliteDataLifecycleRepository(db, new ReadModelStore(db)),
      (providerId) =>
        userControl
          .listCognitionModelProfiles()
          .find((profile) => profile.profileId === providerId)?.credentialFingerprint ?? null,
    );
    const configurationStore = new SqliteConfigurationRepository(db);
    const sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)),
      dataLifecycle,
      configurationStore,
    );
    const cognitionModelConfiguration = new CognitionModelConfiguration(configurationStore);
    distillation = new DistillationConfiguration({
      configurationStore,
      activeModelBudgets: () => {
        const active = userControl
          .listCognitionModelProfiles()
          .find((profile) => profile.state === 'active');
        return active === undefined
          ? null
          : {
              inputBudgetTokens: active.inputBudgetTokens,
              outputBudgetTokens: active.outputBudgetTokens,
            };
      },
    });
    catalog = new ConfigurationCatalog(
      sourceEvidence,
      cognitionModelConfiguration,
      new CognitionConfiguration(configurationStore),
      distillation,
      new ContextConfiguration(configurationStore),
    );
    credentials = new InMemorySecureCredentialStore();
    service = new ModelProfileService({
      userControl,
      dataLifecycle,
      credentials,
      credentialService: TEST_CREDENTIAL_SERVICE,
      credentialAccountFor: (profileId) => `llm-test-${profileId}`,
      modelTimeoutMs: () => catalog.effectiveModelTimeoutMs(),
      distillationReserves: () => distillation.effectiveReserves(),
      adapterFactory: (input) =>
        new OpenAiCompatibleCognitionModelAdapter({
          ...input,
          transport: loopbackHttpsTransport(),
        }),
    });
    server = new SmokeContractServer();
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function createCandidate(
    endpointUrl: string,
    overrides: Partial<{
      modelId: string;
      inputBudgetTokens: number;
      outputBudgetTokens: number;
      withCredential: boolean;
    }> = {},
  ) {
    return service.saveModelProfile({
      role: 'LLM',
      endpointUrl,
      modelId: overrides.modelId ?? 'qwen3-synthetic',
      credential:
        overrides.withCredential === true
          ? { action: 'set', secret: 'sk-synthetic-smoke-secret' }
          : { action: 'clear' },
      inputBudgetTokens: overrides.inputBudgetTokens ?? 4096,
      outputBudgetTokens: overrides.outputBudgetTokens ?? 1024,
    });
  }

  it('walks candidate → verified → active: smoke writes a same-generation receipt, activation CASes exactly one', async () => {
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    expect(candidate.state).toBe('candidate');
    expect(candidate.generation).toBe(1);

    const verified = await service.smokeModelProfile({ profileId: candidate.profileId });
    expect(verified.state).toBe('verified');
    expect(verified.generation).toBe(1);
    expect(verified.verifiedAtMs).toEqual(expect.any(Number));
    expect(verified.capabilityFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(service.currentModelProfile('LLM')).toMatchObject({
      profileId: candidate.profileId,
      state: 'verified',
      generation: 1,
    });

    const activated = await service.activateModelProfile({
      profileId: candidate.profileId,
      expectedGeneration: 1,
    });
    expect(activated.state).toBe('active');
    expect(activated.generation).toBe(1);
    // An active profile without an exact remote grant reports it honestly.
    expect(activated.remoteProcessingGranted).toBe(false);

    // Exactly one active survives a second walk.
    const second = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ profileId: second.profileId });
    const secondActive = await service.activateModelProfile({
      profileId: second.profileId,
      expectedGeneration: 1,
    });
    expect(secondActive.state).toBe('active');
    const stored = userControl.listCognitionModelProfiles();
    expect(stored.filter((profile) => profile.state === 'active')).toHaveLength(1);
    expect(stored.find((profile) => profile.profileId === candidate.profileId)?.state).toBe(
      'retired',
    );
  });

  it('rejects activation without a same-generation smoke receipt and keeps any old active', async () => {
    const first = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ profileId: first.profileId });
    await service.activateModelProfile({ profileId: first.profileId, expectedGeneration: 1 });

    const second = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await expect(
      service.activateModelProfile({ profileId: second.profileId, expectedGeneration: 1 }),
    ).rejects.toBeInstanceOf(ModelProfileVerificationStale);
    expect(
      userControl.listCognitionModelProfiles().find((profile) => profile.state === 'active')
        ?.profileId,
    ).toBe(first.profileId);
  });

  it('invalidates the smoke receipt when the candidate changes: edit bumps generation and returns to unverified', async () => {
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ profileId: candidate.profileId });

    const edited = await service.saveModelProfile({
      role: 'LLM',
      profileId: candidate.profileId,
      expectedGeneration: candidate.generation,
      endpointUrl: `${server.baseUrl}/v1/chat/completions`,
      modelId: 'qwen3-edited',
      credential: { action: 'keep' },
      inputBudgetTokens: 4096,
      outputBudgetTokens: 1024,
    });
    expect(edited.state).toBe('candidate');
    expect(edited.generation).toBe(2);
    // The proven capability fingerprint never survives an edit (P2-02A m2).
    expect(edited.capabilityFingerprint).toBeNull();

    await expect(
      service.activateModelProfile({ profileId: candidate.profileId, expectedGeneration: 1 }),
    ).rejects.toBeInstanceOf(ModelProfileGenerationConflict);
    await expect(
      service.activateModelProfile({ profileId: candidate.profileId, expectedGeneration: 2 }),
    ).rejects.toBeInstanceOf(ModelProfileVerificationStale);
    expect(userControl.listCognitionModelProfiles().every((p) => p.state !== 'active')).toBe(true);
  });

  it('keeps the old active when activation fails the AUTO capability floor', async () => {
    const first = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await service.smokeModelProfile({ profileId: first.profileId });
    await service.activateModelProfile({ profileId: first.profileId, expectedGeneration: 1 });

    // 3000 declared input − 1024 system reserve − 2048 output reserve < 512.
    const weak = await createCandidate(`${server.baseUrl}/v1/chat/completions`, {
      inputBudgetTokens: 3000,
    });
    await service.smokeModelProfile({ profileId: weak.profileId });
    await expect(
      service.activateModelProfile({ profileId: weak.profileId, expectedGeneration: 1 }),
    ).rejects.toBeInstanceOf(ModelContextCapabilityInsufficient);
    expect(
      userControl.listCognitionModelProfiles().find((profile) => profile.state === 'active')
        ?.profileId,
    ).toBe(first.profileId);
  });

  it('activation consumes the configured distillation reserves, not fixed defaults (F1-06)', async () => {
    // 4096 declared input passes under the AUTO reserves (4096−1024−2048=1024).
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`, {
      inputBudgetTokens: 4096,
    });
    await service.smokeModelProfile({ profileId: candidate.profileId });
    // A manual system reserve of 3072 leaves 4096−3072−2048 < 512.
    distillation.configure('distillation.system_reserve_tokens', 3072, 0);
    await expect(
      service.activateModelProfile({ profileId: candidate.profileId, expectedGeneration: 1 }),
    ).rejects.toBeInstanceOf(ModelContextCapabilityInsufficient);
    // Back under AUTO the same profile activates.
    distillation.reset('distillation.system_reserve_tokens', 1);
    await service.activateModelProfile({ profileId: candidate.profileId, expectedGeneration: 1 });
    expect(
      userControl.listCognitionModelProfiles().find((profile) => profile.state === 'active')
        ?.profileId,
    ).toBe(candidate.profileId);
  });

  it('keeps the profile a candidate after a failed smoke and reports the transient failure honestly', async () => {
    server.script = { mode: 'error' };
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await expect(service.smokeModelProfile({ profileId: candidate.profileId })).rejects.toBeInstanceOf(
      CognitionModelTransientFailure,
    );
    const stored = userControl
      .listCognitionModelProfiles()
      .find((profile) => profile.profileId === candidate.profileId);
    expect(stored?.state).toBe('candidate');
    expect(server.requestCount).toBe(3);
  });

  it('consumes the effective cognition.model.timeout_ms for every smoke call', async () => {
    server.script = { mode: 'slow' };
    catalog.change({
      changes: [{ key: 'cognition.model.timeout_ms', value: 1000, expectedRevision: 0 }],
    });
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    await expect(service.smokeModelProfile({ profileId: candidate.profileId })).rejects.toBeInstanceOf(
      CognitionModelTransientFailure,
    );
    expect(
      userControl
        .listCognitionModelProfiles()
        .find((profile) => profile.profileId === candidate.profileId)?.state,
    ).toBe('candidate');
  });

  it('changes the sole catalog timeout without invalidating profile verification or generation', async () => {
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`);
    const verified = await service.smokeModelProfile({ profileId: candidate.profileId });
    expect(verified).toMatchObject({ state: 'verified', generation: 1 });

    catalog.change({
      changes: [{ key: 'cognition.model.timeout_ms', value: 45_000, expectedRevision: 0 }],
    });

    expect(service.currentModelProfile('LLM')).toMatchObject({
      profileId: candidate.profileId,
      state: 'verified',
      generation: 1,
    });
    expect(catalog.effectiveModelTimeoutMs()).toBe(45_000);
  });

  it('sends the stored credential through the adapter and fails when the store lost it', async () => {
    const candidate = await createCandidate(`${server.baseUrl}/v1/chat/completions`, {
      withCredential: true,
    });
    const verified = await service.smokeModelProfile({ profileId: candidate.profileId });
    expect(verified.state).toBe('verified');

    await credentials.delete(TEST_CREDENTIAL_SERVICE, `llm-test-${candidate.profileId}`);
    await expect(service.smokeModelProfile({ profileId: candidate.profileId })).rejects.toBeInstanceOf(
      ModelCredentialMissing,
    );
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
      profileId: remote.profileId,
      expectedGeneration: 1,
    });
    expect(activated.state).toBe('active');
    expect(activated.remoteProcessingGranted).toBe(false);

    const userId = userControl.getState().userId;
    dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: remote.profileId,
        profileGeneration: 1,
      }),
    });
    const hinted = service.currentModelProfile('LLM');
    expect(hinted?.state).toBe('active');
    expect(hinted?.remoteProcessingGranted).toBe(true);
    // Editing the profile bumps the generation; the old grant stops matching.
    await service.saveModelProfile({
      role: 'LLM',
      profileId: remote.profileId,
      expectedGeneration: remote.generation,
      endpointUrl: 'https://models.example.com/v1/chat/completions',
      modelId: 'qwen3-edited',
      credential: { action: 'keep' },
      inputBudgetTokens: 4096,
      outputBudgetTokens: 1024,
    });
    expect(service.currentModelProfile('LLM')?.remoteProcessingGranted).toBeNull();
    const eligibility = dataLifecycle.checkEligibility({
      useKind: 'MODEL_PROCESSING',
      userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: remote.profileId,
        profileGeneration: 2,
      }),
    });
    expect(eligibility.eligible).toBe(false);
  });

  it('keeps EMBEDDING/RERANKER honestly unconfigured: no save path, no fake state', async () => {
    await expect(
      service.saveModelProfile({
        role: 'EMBEDDING',
        endpointUrl: 'https://models.example.com/v1/embeddings',
        modelId: 'embed-synthetic',
        credential: { action: 'clear' },
        inputBudgetTokens: 4096,
        outputBudgetTokens: 1024,
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'MODEL_ROLE_UNSUPPORTED' }));
    expect(service.currentModelProfile('EMBEDDING')).toBeNull();
    expect(service.currentModelProfile('RERANKER')).toBeNull();
    expect(userControl.listCognitionModelProfiles()).toHaveLength(0);
  });
});
