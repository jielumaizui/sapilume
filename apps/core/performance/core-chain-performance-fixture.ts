import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_BINDING_CREDENTIAL_SERVICE, agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import { expect } from 'vitest';
import { verifyPerformanceNativeBeforeSeed } from '../../../scripts/core-chain-native-identity.mjs';
import type { ModelTransport } from '../src/adapters/cognition-model/cognition-json-adapter.js';
import { SqliteCognitionRepository } from '../src/adapters/sqlite/cognition-repository.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { openDatabase } from '../src/composition/database-platform-policy.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import type { startCore } from '../src/composition/root.js';
import { canonicalDataUseScopeJson, exactDataUseScope } from '../src/modules/data-lifecycle/data-lifecycle-contract.js';
import { AgentTypeIdSchema, freezeModelDestination } from '../src/modules/user-control/user-control-contract.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../src/platform/platform-adapter.js';
import { SqliteCognitionLexicalStore } from '../src/support/lexical-index/cognition-lexical-store.js';
import { modelDestinationFingerprint } from '../src/support/model-destination-fingerprint.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import { freePort } from '../src/test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../src/test-support/isolated-agent-probes.mjs';

const productionStart = (await import('../dist/composition/root.js')).startCore as unknown as typeof startCore;
const installationId = '511c8d01-46c4-4a85-91e4-b74bc8e196ef';
export const agentTypes = ['claude-code', 'codex', 'openclaw', 'hermes', 'opencode', 'cline'] as const;
const detected = (version: string) => Promise.resolve({ cli: { version, error: null }, installationId, installationIdError: null });
const configured = () => Promise.resolve({ configured: true, definitionDigest: 'sha256:isolated-chain-plugin', error: null });

// Exercise production owners, SQLite, real Context worker and all six adapter
// ports. Only OS credentials/probes and the remote model transport are fake.
export const modelTransport: ModelTransport = async (_url, init) => {
  const body = JSON.parse(init.body) as { model: string; dimensions?: number; input?: unknown; messages: { role: string; content: string }[] };
  if (body.input !== undefined) {
    const dimension = Number(body.model.split('-').at(-1));
    if (![384, 1536, 3072].includes(dimension)) throw new Error('Unexpected synthetic embedding dimension');
    return Response.json({
      model: body.model,
      usage: { prompt_tokens: 8, total_tokens: 8 },
      data: [{ index: 0, embedding: Array.from({ length: dimension }, (_, i) => (i === 0 ? 1 : 0)) }],
    });
  }
  const request = JSON.parse(body.messages.find((message) => message.role === 'user')!.content) as {
    spans: { spanId: string; sourceRevisionId: string; text: string }[];
    modelPurpose?: string;
    triggerKind?: string;
    windowBoundaryConstraint?: unknown;
  };
  const producer = agentTypes.find((agent) => request.spans.some((span) => span.text.includes(`raw-${agent}-only`)));
  return Response.json({
    model: body.model,
    usage: { prompt_tokens: 100, completion_tokens: 80 },
    choices: [
      {
        message: {
          content: JSON.stringify({
            ...(request.triggerKind === 'AUTOMATIC_WINDOW'
              ? {
                  windowContentResult: { kind: 'PROPOSED' },
                  windowBoundaryReview:
                    request.windowBoundaryConstraint === undefined
                      ? null
                      : { decision: 'CLOSE', reasonCode: 'SYNTHETIC_COMPLETE_TURN', openClaimSpanIds: [], revisitTrigger: null },
                }
              : {}),
            interpretations: [
              {
                statement: producer === undefined ? 'The synthetic orchard has three trees.' : `Orchard cross-agent policy from ${producer}.`,
                type: 'WorldClaim',
                targetSpanIds: request.spans.map((span) => span.spanId),
                sourceRevisionIds: [...new Set(request.spans.map((span) => span.sourceRevisionId))],
                applicability: {
                  summary: 'orchard work',
                  activities: ['orchard care'],
                  objects: ['orchard'],
                  toolsTechnologies: [],
                  environments: [],
                  audiences: [],
                },
                allowedInfluence: ['RETRIEVAL', 'REASONING'],
                temporalValidity: { kind: 'STANDING' },
                assertionStatus: 'AUTO_DERIVED',
                confidence: 0.9,
                rationaleSummary: 'Synthetic exact source summary.',
                relations: [],
              },
            ],
          }),
        },
      },
    ],
  });
};

export async function createPerformanceCore(
  transport: ModelTransport = modelTransport,
  restoreFrom?: string,
  conversationHistoryReaders: NonNullable<NonNullable<Parameters<typeof startCore>[0]>['conversationHistoryReaders']> = [],
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-runtime-cross-agent-'));
  let started: Awaited<ReturnType<typeof productionStart>> | undefined;
  let dataDirRetired = true;
  try {
    if (restoreFrom !== undefined) copyFileSync(restoreFrom, join(dataDir, 'sapilume.db'));
    const seed = openDatabase(join(dataDir, 'sapilume.db'), 1000);
    dataDirRetired = false;
    let seedError: { value: unknown } | undefined;
    try {
      verifyPerformanceNativeBeforeSeed();
      const pageSize = Number(process.env['SAPILUME_S08_PAGE_SIZE']);
      expect([4096, 16384]).toContain(pageSize);
      if (restoreFrom === undefined) {
        expect(seed.pragmaValue<number>('page_count')).toBe(0);
        seed.exec(`PRAGMA page_size=${pageSize}`);
        seed.exec('PRAGMA cache_size=-65536');
      }
      expect(seed.pragmaValue<number>('page_size')).toBe(pageSize);
      runMigrations(seed, defaultMigrationsDir);
      if (restoreFrom === undefined) {
        seed.run("INSERT INTO uc_users VALUES ('performance-user', 'en', 'done', 1, 1)");
        for (const agentType of agentTypes) {
          seed.run("INSERT INTO uc_agent_registrations VALUES (?, ?, 'primary', 1, 1)", `perf-${agentType}`, agentType);
          seed.run("INSERT INTO uc_agent_connection_preferences VALUES (?, 'enabled', 1)", `perf-${agentType}`);
        }
      }
    } catch (error) {
      seedError = { value: error };
      throw error;
    } finally {
      try {
        seed.close();
        dataDirRetired = true;
      } catch (cleanupError) {
        if (seedError) throw new AggregateError([seedError.value, cleanupError], 'Performance seed setup and close failed');
        throw cleanupError;
      }
    }
    const credentials = new InMemorySecureCredentialStore();
    const transportCalls: { url: string; body: string }[] = [];
    const observedTransport: ModelTransport = async (url, init) => {
      transportCalls.push({ url, body: init.body });
      return transport(url, init);
    };
    const options = {
      dataDir,
      port: await freePort(),
      autoOpen: false,
      platform: new FakePlatformAdapter(dataDir, credentials),
      modelTransport: observedTransport,
      conversationHistoryReaders,
      ...ISOLATED_AGENT_PROBES,
      claudeCodeProbe: { probeClaudeCode: () => detected('2.1.299') },
      claudeCodeHookProbe: { probeClaudeCodeHooks: configured },
      openCodeProbe: { probeOpenCode: () => detected('1.19.0') },
      openCodePluginProbe: { probeOpenCodePlugin: configured },
      hermesProbe: { probeHermes: () => detected('0.22.0') },
      hermesPluginProbe: { probeHermesPlugin: async () => ({ ...(await configured()), damaged: false }) },
      clineProbe: { probeCline: () => detected('3.0.71') },
      clinePluginProbe: { probeClinePlugin: configured },
      openClawProbe: { probeOpenClaw: () => detected('2026.10.3') },
      openClawPluginProbe: { probeOpenClawPlugin: configured },
      codexProbe: {
        probeCodex: async () => ({
          cli: { version: '0.162.1', error: null },
          desktop: { version: null, error: null },
          ideExtensionDetected: false,
          ideExtensionError: null,
          codexInstallationId: installationId,
          codexInstallationIdError: null,
        }),
      },
      codexPluginProbe: {
        probeCodexPlugin: async () => ({
          marketplaceRegistered: true,
          marketplaceSource: '/isolated',
          pluginRegistered: true,
          cachePresent: true,
          pluginInstalled: true,
          pluginEnabled: true,
          installedVersion: '0.1.0',
          mcpServerConfigured: true,
          definitionDigest: 'sha256:isolated-codex',
          error: null,
        }),
      },
    };
    const startupStart = performance.now();
    dataDirRetired = false;
    const core = await productionStart(options);
    const startupMs = performance.now() - startupStart;
    started = core;
    const geometry = {
      dataDir,
      restoreFrom: restoreFrom ?? null,
      pageSize: core.stack.db.pragmaValue<number>('page_size'),
      cacheSize: core.stack.db.pragmaValue<number>('cache_size'),
      journal: core.stack.db.pragmaValue<string>('journal_mode'),
      synchronous: core.stack.db.pragmaValue<number>('synchronous'),
      mmap: core.stack.db.pragmaValue<number>('mmap_size'),
      autoCheckpoint: core.stack.db.pragmaValue<number>('wal_autocheckpoint'),
    };
    expect(geometry).toMatchObject({
      pageSize: Number(process.env['SAPILUME_S08_PAGE_SIZE']),
      cacheSize: -65536,
      journal: 'wal',
      synchronous: 2,
      mmap: 0,
      autoCheckpoint: (12 * 1024 * 1024) / Number(process.env['SAPILUME_S08_PAGE_SIZE']),
    });
    appendFileSync(process.env['SAPILUME_PERF_OUTPUT'] + '.geometry.jsonl', JSON.stringify(geometry) + '\n');

    await core.stack.durableWorkRunner.stop();
    const agents = [];
    for (const agentType of agentTypes) {
      const connection = core.stack.userControl.getPrimaryAgentConnection(AgentTypeIdSchema.parse(agentType))!;
      await core.stack.agentGateway.rebindAgent(connection.agentRegistrationId);
      const connector = core.stack.agentGateway.connectorFor(agentType)!;
      const identity = { agentType, surfaceId: agentType === 'openclaw' ? 'im-gateway' : 'tui', connectorInstallationId: installationId };
      const native = {
        ...identity,
        capabilityFingerprint: agentConnectorCapabilityFingerprint(identity),
        nativeSessionId: 'same-session',
        nativeTurnId: 'same-turn',
      };
      const response = await connector.bootstrap({
        ...identity,
        capabilityFingerprint: native.capabilityFingerprint,
        nativeSessionId: native.nativeSessionId,
        lifecycleSource: 'STARTUP',
      });
      expect(response.outcome).toBe('CONNECTED');
      const secret = (await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, response.bindingKeychainAccount!))!;
      const useKind = 'CONTEXT_DELIVERY';
      if (restoreFrom === undefined)
        core.stack.db.run(
          `INSERT INTO dl_data_use_grants
      (permission_id,use_kind,user_id,scope_json,state,generation,retention_policy,created_at_ms,updated_at_ms)
      VALUES (?, ?, 'performance-user', ?, 'granted', 1, 'KEEP_UNTIL_USER_DELETES', 1, 1)`,
          `perf-context-${agentType}`,
          useKind,
          canonicalDataUseScopeJson(exactDataUseScope({ agent: connection.agentRegistrationId })),
        );
      agents.push({ agentType, connector, native, secret, registrationId: connection.agentRegistrationId });
    }
    core.stack.db.run("UPDATE dl_data_use_generations SET current_generation=1 WHERE use_kind='CONTEXT_DELIVERY'");
    return {
      core,
      agents,
      options,
      startupMs,
      transportCalls,
      async close(snapshotPath?: string) {
        await core.close();
        if (snapshotPath !== undefined) {
          const wal = join(dataDir, 'sapilume.db-wal');
          expect(!existsSync(wal) || statSync(wal).size === 0, 'Closed canonical database must have no uncheckpointed WAL').toBe(true);
          copyFileSync(join(dataDir, 'sapilume.db'), snapshotPath);
        }
        rmSync(dataDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    const errors: unknown[] = [error];
    try {
      if (started) {
        await started.close();
        dataDirRetired = true;
      }
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    // Failed close/startup does not prove that native users have released SQLite.
    // Keep the isolated directory as evidence until retirement is confirmed.
    if (dataDirRetired) {
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch (cleanupError) {
        errors.push(cleanupError);
      }
    }
    if (errors.length > 1) throw new AggregateError(errors, 'Performance fixture setup and cleanup failed');
    throw error;
  }
}

export type PerformanceCore = Awaited<ReturnType<typeof createPerformanceCore>>;

export function sourceCell(cell: string) {
  const index = Number(cell.slice(1)) - 1;
  if (index >= 12) return { sourceBytes: 65536, spanBytes: 65536, shared: index === 12, partitioned: index === 12 };
  return {
    sourceBytes: index < 6 ? 65536 : 4 * 1024 * 1024,
    spanBytes: [512, 4096, 65536][Math.floor((index % 6) / 2)]!,
    shared: index % 2 === 0,
    partitioned: false,
  };
}

/** Seed only the agreed synthetic corpus before measuring real Core requests. */
export async function seedPerformanceCorpus(fixture: PerformanceCore, cell: string) {
  const db = fixture.core.stack.db;
  const size = cell === 'W02' ? 8 : cell.startsWith('R') ? [1000, 10000, 100000, 10000, 10000, 10000][Number(cell.slice(1)) - 1]! : 1000;
  const shape = cell.startsWith('S') ? sourceCell(cell) : { sourceBytes: 65536, spanBytes: 512, shared: true, partitioned: false };
  const sourceCount = shape.shared ? 1 : 40;
  const payload = Buffer.alloc(shape.sourceBytes, 97);
  Buffer.from('Orchard irrigation evidence.').copy(payload);
  const repository = new SqliteCognitionRepository(db, new ReadModelStore(db));
  const expectedQuotes = new Map<string, string>();
  const spanByRange = new Map<string, string>();
  const refs: { sourceId: string; sourceRevisionId: string; evidenceSpanId: string; ordinal: number }[] = [];
  db.transaction(() => {
    for (let i = 0; i < sourceCount; i++) {
      db.run(
        `INSERT INTO se_sources(source_id,user_id,source_kind,stable_origin_key,source_generation,lifecycle_state,created_at_ms)
        VALUES (?, 'performance-user','FILE',?,1,'ACTIVE',1)`,
        `perf-source-${i}`,
        Buffer.from(`source-${i}`),
      );
      db.run(
        `INSERT INTO se_content_objects(content_id,sha256,byte_length,payload,created_at_ms) VALUES (?,?,?,?,1)`,
        `perf-content-${i}`,
        createHash('sha256').update(payload).digest('hex'),
        payload.length,
        payload,
      );
      db.run(
        `INSERT INTO se_source_revisions(source_revision_id,source_id,revision_seq,revision_kind,completeness,content_id,
        permission_generation_observed,deletion_generation_observed,committed_at_ms)
        VALUES (?,?,1,'FILE_IMPORTED','COMPLETE',?,0,0,1)`,
        `perf-source-revision-${i}`,
        `perf-source-${i}`,
        `perf-content-${i}`,
      );
      db.run(
        `INSERT INTO se_evidence(evidence_id,source_revision_id,role,fragment_ordinal,created_at_ms)
        VALUES (?,?,'DOCUMENT',0,1)`,
        `perf-evidence-${i}`,
        `perf-source-revision-${i}`,
      );
    }
    for (let i = 0; i < 40; i++) {
      const owner = shape.shared ? 0 : i;
      const start = shape.partitioned ? i * 1638 : shape.shared ? Math.min(i * 257, shape.sourceBytes - shape.spanBytes) : 0;
      const end = shape.partitioned ? (i === 39 ? 65536 : (i + 1) * 1638) : start + shape.spanBytes;
      const rangeKey = `${owner}:${start}:${end}`;
      const spanId = spanByRange.get(rangeKey) ?? `perf-span-${i}`;
      if (!spanByRange.has(rangeKey))
        db.run(
          `INSERT INTO se_evidence_spans(evidence_span_id,evidence_id,start_utf8_byte,end_utf8_byte,quote_sha256,created_at_ms)
        VALUES (?,?,?,?,?,1)`,
          spanId,
          `perf-evidence-${owner}`,
          start,
          end,
          createHash('sha256').update(payload.subarray(start, end)).digest('hex'),
        );
      spanByRange.set(rangeKey, spanId);
      expectedQuotes.set(spanId, payload.subarray(start, end).toString('utf8'));
      refs.push({ sourceId: `perf-source-${owner}`, sourceRevisionId: `perf-source-revision-${owner}`, evidenceSpanId: spanId, ordinal: 0 });
    }
    repository.insertTrigger({
      triggerId: 'perf-trigger',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: null,
      observedDeletionGeneration: 0,
      processorVersion: 'core-chain-performance',
      priority: 1,
      createdAtMs: 1,
      requestIdFingerprint: null,
    });
    repository.insertOperation({
      operationId: 'perf-operation',
      operationKind: 'INTERPRETATION',
      triggerId: 'perf-trigger',
      state: 'completed',
      inputDigest: 'perf',
      permissionSnapshot: null,
      interpretationRounds: 0,
      retryCount: 0,
      nextRunAtMs: null,
      waitingDeadlineMs: null,
      lastErrorCode: null,
      claimToken: null,
      claimedAtMs: null,
      leaseUntilMs: null,
      resultRevisionId: null,
      failureCode: null,
      createdAtMs: 1,
      updatedAtMs: 1,
      terminalAtMs: 1,
    });
    for (let i = 0; i < size; i++) {
      const suffix = String(i).padStart(6, '0');
      repository.insertCognitionWithFirstRevision({
        cognitionId: `perf-cognition-${suffix}`,
        revisionId: `perf-revision-${suffix}`,
        statement: i < 44 ? `Orchard irrigation policy ${suffix}: preserve the canonical owner.` : `Unrelated filler ${suffix}.`,
        type: i === 4 ? 'UserDirective' : 'WorldClaim',
        applicability: { summary: 'orchard', activities: [], objects: [], toolsTechnologies: [], environments: [], audiences: [] },
        allowedInfluence: i === 3 ? ['REASONING'] : ['RETRIEVAL'],
        temporalValidity:
          i === 1 ? { kind: 'EXPIRES_AT', expiresAtMs: 2 } : i === 2 ? { kind: 'EFFECTIVE_FROM', effectiveFromMs: 4102444800000 } : { kind: 'STANDING' },
        uncertainty: 0.1,
        assertion: 'USER_CONFIRMED',
        createdByOperationId: 'perf-operation',
        basisSpanRefs: [refs[Math.max(0, i - 4) % 40]!],
        createdAtMs: i + 1,
      });
    }
    db.run(
      `INSERT INTO cg_admission_decisions (admission_decision_id,operation_id,proposal_id,decision,reason_code,result_cognition_id,
      result_revision_id,created_at_ms) VALUES ('perf-relation-decision','perf-operation',NULL,'ACCEPT','PERFORMANCE_FIXTURE',
      'perf-cognition-000005','perf-revision-000005',1)`,
    );
    db.run(
      `INSERT INTO cg_relations (relation_id,from_revision_id,to_revision_id,relation_type,admission_decision_id,created_by_operation_id,
      explanation,lifecycle_state,created_at_ms) VALUES ('perf-relation','perf-revision-000005',?,'SUPPORTS','perf-relation-decision',
      'perf-operation',NULL,'ACTIVE',1)`,
      size === 8 ? 'perf-revision-000006' : 'perf-revision-000500',
    );
    db.run(`INSERT INTO cg_delivery_exceptions(cognition_id,agent_registration_id,decision,authorized_by_user_id,created_at_ms,updated_at_ms)
      VALUES ('perf-cognition-000000','perf-codex','DENY','performance-user',1,1)`);
  });
  new SqliteCognitionLexicalStore(db).rebuild(repository.listCurrentRevisionRefs(), 1);
  await fixture.core.stack.cognitionLexicalIndex.drainRebuild(Date.now(), new AbortController().signal);
  expect(fixture.core.stack.cognitionLexicalIndex.projectionStatus().isCurrent).toBe(true);
  const spans = fixture.core.stack.sourceEvidence.read({
    mode: 'EXACT_SPANS',
    purpose: 'CONTEXT_PACKAGING',
    evidenceSpanIds: refs.map((ref) => ref.evidenceSpanId),
  }).spans;
  expect(refs).toHaveLength(40);
  expect(spans).toHaveLength(expectedQuotes.size);
  for (const span of spans) {
    expect(span.eligibleForContext).toBe(true);
    expect(span.quote.length).toBeGreaterThan(0);
    expect(span.quote).toBe(expectedQuotes.get(span.evidenceSpanId));
  }
  if (/^R0[4-6]$/.test(cell)) installPerformanceVectors(fixture, [384, 1536, 3072][Number(cell.slice(1)) - 4]!);
  return { size, shape };
}

/** A frozen, already completed generation; requests still use real grant/admission/query owners. */
export function installPerformanceVectors(fixture: PerformanceCore, dimension: number) {
  const db = fixture.core.stack.db;
  const identity = new SqliteCognitionRepository(db, new ReadModelStore(db)).cognitionHeadIdentity();
  const destination = freezeModelDestination('https://models.example.com/v1/embeddings')!;
  const fingerprint = modelDestinationFingerprint(destination);
  const capability = `sha256:${'b'.repeat(64)}`;
  db.transaction(() => {
    db.run(
      `INSERT INTO uc_cognition_model_profiles (profile_id,model_role,adapter_kind,endpoint_url,model_id,destination_json,limits_json,
      capability_fingerprint,state,generation,created_at_ms,updated_at_ms) VALUES ('perf-embedding','EMBEDDING','OPENAI_COMPATIBLE',?,?,?,?,?,
      'active',1,1,1)`,
      'https://models.example.com/v1/embeddings',
      `perf-embed-${dimension}`,
      JSON.stringify(destination),
      JSON.stringify({ kind: 'EMBEDDING', dimension, timeoutMs: 1000 }),
      capability,
    );
    db.run("UPDATE dl_data_use_generations SET current_generation=2 WHERE use_kind='MODEL_PROCESSING'");
    for (const [id, purpose, generation] of [
      ['perf-index', 'EMBEDDING_INDEX', 1],
      ['perf-query', 'EMBEDDING_QUERY', 2],
    ] as const) {
      db.run(
        `INSERT INTO dl_data_use_grants (permission_id,use_kind,user_id,scope_json,state,generation,retention_policy,created_at_ms,
        updated_at_ms) VALUES (?,'MODEL_PROCESSING','performance-user',?,'granted',?,'KEEP_UNTIL_USER_DELETES',1,1)`,
        id,
        canonicalDataUseScopeJson(
          exactDataUseScope({
            processingLocation: 'REMOTE',
            provider: 'perf-embedding',
            profileGeneration: 1,
            modelRole: 'EMBEDDING',
            modelPurpose: purpose,
            destinationFingerprint: fingerprint,
          }),
        ),
        generation,
      );
    }
    db.run(
      `INSERT INTO app_cognition_vector_generations (generation_id,profile_id,profile_generation,destination_fingerprint,capability_fingerprint,
      model_id,dimension,normalization,permission_id,permission_generation,deletion_generation,cognition_watermark,current_head_digest,
      expected_item_count,status,created_at_ms,activated_at_ms) VALUES ('perf-vector','perf-embedding',1,?,?,?,?, 'L2','perf-index',1,0,?,?,?,
      'ACTIVE',1,1)`,
      fingerprint,
      capability,
      `perf-embed-${dimension}`,
      dimension,
      identity.watermark,
      identity.currentHeadDigest,
      identity.activeHeadCount,
    );
    const vector = new Float32Array(dimension);
    vector[0] = 1;
    for (let ordinal = 0; ordinal < identity.activeHeadCount; ordinal++) {
      const suffix = String(ordinal).padStart(6, '0');
      db.run(
        `INSERT INTO app_cognition_vector_items (generation_id,ordinal,cognition_id,revision_id,status,vector,due_at_ms,completed_at_ms) VALUES
        ('perf-vector',?,?,?,'COMPLETED',?,1,1)`,
        ordinal,
        `perf-cognition-${suffix}`,
        `perf-revision-${suffix}`,
        Buffer.from(vector.buffer),
      );
    }
  });
  expect(fixture.core.stack.cognitionVectorGeneration.queryAdmission()).toMatchObject({
    generationId: 'perf-vector',
    dimension,
    cognitionWatermark: identity.watermark,
    currentHeadDigest: identity.currentHeadDigest,
  });
}

/** Fixed pre-existing synthetic configuration; normal runtime admission remains active. */
export function installPerformanceLlm(fixture: PerformanceCore) {
  const db = fixture.core.stack.db;
  const endpoint = 'https://models.example.com/v1/chat/completions';
  const destination = freezeModelDestination(endpoint)!;
  const fingerprint = modelDestinationFingerprint(destination);
  db.run(
    `INSERT INTO uc_cognition_model_profiles (profile_id,model_role,adapter_kind,endpoint_url,model_id,destination_json,limits_json,
    capability_fingerprint,state,generation,created_at_ms,updated_at_ms) VALUES ('perf-llm','LLM','OPENAI_COMPATIBLE',?,'perf-chain-model',?,?,?,
    'active',1,1,1)`,
    endpoint,
    JSON.stringify(destination),
    JSON.stringify({ kind: 'LLM', inputBudgetTokens: 16000, outputBudgetTokens: 8192, timeoutMs: 5000 }),
    `sha256:${'c'.repeat(64)}`,
  );
  db.run(
    `INSERT INTO dl_data_use_grants (permission_id,use_kind,user_id,scope_json,state,generation,retention_policy,created_at_ms,updated_at_ms)
    VALUES ('perf-llm-grant','MODEL_PROCESSING','performance-user',?,'granted',1,'KEEP_UNTIL_USER_DELETES',1,1)`,
    canonicalDataUseScopeJson(
      exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: 'perf-llm',
        profileGeneration: 1,
        modelRole: 'LLM',
        modelPurpose: 'COGNITION_INTERPRETATION',
        destinationFingerprint: fingerprint,
      }),
    ),
  );
  db.run("UPDATE dl_data_use_generations SET current_generation=1 WHERE use_kind='MODEL_PROCESSING'");
}

export function allowPerformanceCapture(fixture: PerformanceCore, agentType: (typeof agentTypes)[number]) {
  const db = fixture.core.stack.db;
  const generation = agentTypes.indexOf(agentType) + 1;
  db.run(
    `INSERT INTO dl_data_use_grants (permission_id,use_kind,user_id,scope_json,state,generation,retention_policy,created_at_ms,updated_at_ms)
    VALUES (?,'NEW_CONVERSATION_CAPTURE','performance-user',?,'granted',?,'KEEP_UNTIL_USER_DELETES',1,1)`,
    `perf-capture-${agentType}`,
    canonicalDataUseScopeJson(exactDataUseScope({ agent: `perf-${agentType}` })),
    generation,
  );
  db.run("UPDATE dl_data_use_generations SET current_generation=MAX(current_generation,?) WHERE use_kind='NEW_CONVERSATION_CAPTURE'", generation);
}

export function installPerformanceReranker(fixture: PerformanceCore) {
  const db = fixture.core.stack.db;
  const endpoint = 'https://models.example.com/v1/rerank';
  const destination = freezeModelDestination(endpoint)!;
  db.run(
    `INSERT INTO uc_cognition_model_profiles (profile_id,model_role,adapter_kind,endpoint_url,model_id,destination_json,limits_json,
    capability_fingerprint,state,generation,created_at_ms,updated_at_ms) VALUES ('perf-reranker','RERANKER','OPENAI_COMPATIBLE',?,
    'perf-rerank-model',?,?,?,'active',1,1,1)`,
    endpoint,
    JSON.stringify(destination),
    JSON.stringify({ kind: 'RERANKER', candidateLimit: 40, timeoutMs: 1000 }),
    `sha256:${'e'.repeat(64)}`,
  );
  db.run(
    `INSERT INTO dl_data_use_grants (permission_id,use_kind,user_id,scope_json,state,generation,retention_policy,created_at_ms,updated_at_ms)
    VALUES ('perf-rerank-grant','MODEL_PROCESSING','performance-user',?,'granted',1,'KEEP_UNTIL_USER_DELETES',1,1)`,
    canonicalDataUseScopeJson(
      exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: 'perf-reranker',
        profileGeneration: 1,
        modelRole: 'RERANKER',
        modelPurpose: 'RERANK',
        destinationFingerprint: modelDestinationFingerprint(destination),
      }),
    ),
  );
  db.run("UPDATE dl_data_use_generations SET current_generation=1 WHERE use_kind='MODEL_PROCESSING'");
}

/** Setup only: drain the real initial projections before scheduling a timed idle lane. */
export async function settlePerformanceMaintenance(fixture: PerformanceCore) {
  const heads = fixture.core.stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_cognitions')!.n;
  const sources = fixture.core.stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')!.n;
  const maximumPasses = heads + sources + 100;
  for (let pass = 0; pass < maximumPasses; pass++) {
    if ((await fixture.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] })) === 0) return;
  }
  throw new Error('Synthetic fixture maintenance failed to become idle');
}
