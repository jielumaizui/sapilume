import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteCognitionRepository } from '../../adapters/sqlite/cognition-repository.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { SqliteConnectorTurnRepository } from '../../adapters/sqlite/connector-turn-repository.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { OpenAiCompatibleCognitionModelAdapter } from '../../adapters/cognition-model/openai-compatible-adapter.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { SqliteCognitionLexicalStore } from '../../support/lexical-index/cognition-lexical-store.js';
import { CognitionLexicalIndex } from '../../support/lexical-index/cognition-lexical-index.js';
import { ConnectorTurns } from '../connector-turn/connector-turn.js';
import { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { UserControl } from '../user-control/user-control.js';
import { SourceEvidence } from '../source-evidence/source-evidence.js';
import {
  Cognition,
  CognitionConfiguration,
  type CognitionTerminalFailure,
} from './cognition.js';
import { CognitionSourceChangeSuspender } from './cognition-source-change-suspender.js';
import { DistillationConfiguration } from './distillation-configuration.js';
import {
  CognitionCommandInvalid,
  type CognitionChannel,
} from './cognition-contract.js';
import type { CognitionModelPort, TemporalValidity } from './cognition-model-port.js';

/**
 * F1-05 RED: the explicit Cognition command pipeline (implementation plan
 * §11 F1-05 RED/failure list). The model side is the real F1-04 adapter
 * against a local contract server — never a stubbed model port.
 */

interface ScriptedInterpretation {
  statement?: string;
  type?: string;
  targetSpanIds?: 'window' | string[];
  uncertainty?: 'LOW' | 'MEDIUM' | 'HIGH';
  scope?: 'TASK_LOCAL' | 'PROJECT' | 'PROJECT_AGENT' | 'USER_GLOBAL';
  allowedInfluence?: string[];
  persistence?: 'DURABLE' | 'TASK_LOCAL';
  temporalValidity?: TemporalValidity;
  /** F1-07: the relation judgment against one listed request candidate. */
  relation?: { revisionId: string; kind: 'SAME' | 'NARROWS' | 'CONTRADICTS' } | null;
}

class ContractServer {
  readonly recorded: Array<Record<string, unknown>> = [];
  private server: Server | null = null;
  baseUrl = '';
  interpretations: ScriptedInterpretation[] = [{}];
  respond: ((body: Record<string, unknown>) => {
    status: number;
    body: unknown;
    delayMs?: number;
  }) | null = null;

  async start(): Promise<void> {
    this.server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        this.recorded.push(body);
        const scripted = this.respond?.(body) ?? { status: 200, body: this.validBatch(body) };
        const respond = () => {
          response.writeHead(scripted.status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(scripted.body));
        };
        if (scripted.delayMs === undefined) {
          respond();
        } else {
          setTimeout(respond, scripted.delayMs);
        }
      });
    });
    await new Promise<void>((resolveListen) => {
      this.server?.listen(0, '127.0.0.1', resolveListen);
    });
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolveClose) => this.server?.close(() => resolveClose()));
    this.server = null;
  }

  validBatch(body: Record<string, unknown>): Record<string, unknown> {
    const messages = body['messages'] as Array<{ role: string; content: string }>;
    const userPayload = JSON.parse(
      messages.find((message) => message.role === 'user')?.content ?? '{}',
    ) as { spans: Array<{ spanId: string; sourceRevisionId: string }> };
    const windowSpanIds = userPayload.spans.map((span) => span.spanId);
    const windowRevisionIds = [...new Set(userPayload.spans.map((span) => span.sourceRevisionId))];
    return {
      id: 'chatcmpl-contract',
      choices: [
        {
          message: {
            role: 'assistant',
            content: JSON.stringify({
              interpretations: this.interpretations.map((script, index) => ({
                statement: script.statement ?? `Synthetic contract statement ${index + 1}.`,
                type: script.type ?? 'UserPreference',
                targetSpanIds:
                  script.targetSpanIds === 'window' || script.targetSpanIds === undefined
                    ? windowSpanIds
                    : script.targetSpanIds,
                sourceRevisionIds: windowRevisionIds,
                uncertainty: script.uncertainty ?? 'LOW',
                scope: script.scope ?? 'PROJECT',
                allowedInfluence: script.allowedInfluence ?? ['RETRIEVAL'],
                persistence: script.persistence ?? 'DURABLE',
                temporalValidity: script.temporalValidity ?? { kind: 'STANDING' },
                relation: script.relation ?? null,
              })),
            }),
          },
        },
      ],
    };
  }
}

describe('Cognition explicit command pipeline (F1-05)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let server: ContractServer;
  let userControl: UserControl;
  let dataLifecycle: DataLifecycle;
  let sourceEvidence: SourceEvidence;
  let turns: ConnectorTurns;
  let configuration: CognitionConfiguration;
  let cognition: Cognition;
  let userId: string;
  let projectId: string;
  let registrationId: string;
  let modelAvailable: boolean;
  let terminalFailures: CognitionTerminalFailure[];
  let evidenceWaitMaxMs: number;
  let modelTimeoutMs: number;
  let cognitionClaimLeaseMs: number;
  let lexicalIndex: CognitionLexicalIndex;
  let distillation: DistillationConfiguration;
  let modelAdapterOverride: CognitionModelPort | null;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-cognition-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    server = new ContractServer();
    await server.start();
    userControl = new UserControl(new SqliteUserControlRepository(db));
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      dataLifecycle,
      new SqliteConfigurationRepository(db),
    );
    turns = new ConnectorTurns(new SqliteConnectorTurnRepository(db));
    userId = userControl.getState().userId;
    registrationId = userControl.registerAgent('codex', 'enabled').agentRegistrationId;
    projectId = userControl.createProject('Alpha').projectId;
    configuration = new CognitionConfiguration(new SqliteConfigurationRepository(db));
    distillation = new DistillationConfiguration({
      configurationStore: new SqliteConfigurationRepository(db),
      activeModelBudgets: () =>
        modelAvailable ? { inputBudgetTokens: 4096, outputBudgetTokens: 1024 } : null,
    });
    modelAvailable = true;
    evidenceWaitMaxMs = 30_000;
    modelTimeoutMs = 5_000;
    cognitionClaimLeaseMs = 30_000;
    modelAdapterOverride = null;
    terminalFailures = [];
    const lexicalStore = new SqliteCognitionLexicalStore(db);
    lexicalIndex = new CognitionLexicalIndex({
      store: lexicalStore,
      projectionSource: () => cognition,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 30_000,
    });
    cognition = buildCognition(lexicalIndex, lexicalStore);
    dataLifecycle.attachLifecycle({
      // Keep the fixture on the composed F1-10 delete path: projections
      // detach first, Cognition records the suspension/re-evaluation, and
      // SourceEvidence is physically erased last. A reduced old fixture
      // would test an impossible production topology.
      participants: [
        lexicalIndex,
        new CognitionSourceChangeSuspender(cognition),
        cognition,
        sourceEvidence,
      ],
      sourceResolution: sourceEvidence,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 30_000,
    });
    grantModelProcessing();
  });

  afterEach(async () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    await server.stop();
  });

  function buildCognition(
    candidates: CognitionLexicalIndex,
    receipts: SqliteCognitionLexicalStore,
  ): Cognition {
    return new Cognition({
      repository: new SqliteCognitionRepository(db),
      sourceEvidence,
      dataLifecycle,
      scopeAuthorization: userControl,
      modelResolver: () =>
        Promise.resolve(
          modelAvailable
            ? {
                adapter:
                  modelAdapterOverride ??
                  new OpenAiCompatibleCognitionModelAdapter({
                    endpointUrl: `${server.baseUrl}/v1/chat/completions`,
                    modelId: 'qwen3-synthetic',
                    credentialSecret: null,
                    inputBudgetTokens: 4096,
                    outputBudgetTokens: 1024,
                  }),
                profileId: 'profile-1',
                profileGeneration: 1,
                processingLocation: 'LOCAL' as const,
              }
            : null,
        ),
      configuration,
      distillation,
      relationCandidates: candidates,
      lexicalReceipts: receipts,
      userId: () => userId,
      modelTimeoutMs: () => modelTimeoutMs,
      evidenceWaitMaxMs: () => evidenceWaitMaxMs,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: cognitionClaimLeaseMs,
      onTerminalFailure: (failure) => {
        terminalFailures.push(failure);
      },
    });
  }

  function grantModelProcessing(): void {
    dataLifecycle.grantScopedUse({
      useKind: 'COGNITION_MODEL_PROCESSING',
      userId,
      projectId,
      processingLocation: 'LOCAL',
      providerId: 'profile-1',
      profileGeneration: 1,
    });
  }

  function captureTurn(
    prompt: string,
    stop: string | null,
    nativeTurnId: string,
  ): {
    promptSpanId: string;
    stopSpanId: string | null;
    sourceRevisionId: string;
    sourceId: string;
  } {
    const turn = turns.begin({
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId,
      agentSessionGeneration: 1,
      projectId,
      projectResolution: 'EXACT',
      capturePermissionGeneration: 1,
      contextPermissionGeneration: null,
      deletionGenerationObserved: 0,
    });
    const capture = (
      kind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED',
      payload: string,
      acceptanceSeq: number,
    ) =>
      sourceEvidence.captureConversation({
        turnId: turn.turnId,
        agentRegistrationId: registrationId,
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId,
        projectId,
        eventIdentityKey: `event-${nativeTurnId}-${kind}`,
        acceptanceSeq,
        agentSessionGeneration: 1,
        eventKind: kind,
        payload,
        payloadSha256: `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`,
        stopCycle: kind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
        stopHookActive: kind === 'ASSISTANT_STOP_OBSERVED' ? false : null,
        permissionGeneration: 1,
        deletionGenerationObserved: 0,
        occurredAtMs: null,
        capturedAtMs: 1,
        receivedAtMs: 1,
      });
    const promptCommit = capture('USER_PROMPT_SUBMITTED', prompt, 1);
    const stopCommit = stop === null ? null : capture('ASSISTANT_STOP_OBSERVED', stop, 2);
    const revision = db.get<{ source_id: string }>(
      'SELECT source_id FROM se_source_revisions WHERE source_revision_id = ?',
      promptCommit.sourceRevisionId,
    );
    return {
      promptSpanId: promptCommit.evidenceSpanId,
      stopSpanId: stopCommit?.evidenceSpanId ?? null,
      sourceRevisionId: promptCommit.sourceRevisionId,
      sourceId: revision?.source_id ?? '',
    };
  }

  function captureText(
    payload: string,
    nativeTurnId: string,
  ): { evidenceSpanId: string; sourceRevisionId: string; sourceId: string } {
    const captured = captureTurn(payload, null, nativeTurnId);
    return {
      evidenceSpanId: captured.promptSpanId,
      sourceRevisionId: captured.sourceRevisionId,
      sourceId: captured.sourceId,
    };
  }

  function importFile(text: string): { evidenceSpanId: string; sourceRevisionId: string } {
    const grant = dataLifecycle.grantScopedUse({
      useKind: 'MANUAL_FILE_IMPORT',
      userId,
      projectId,
      operationId: 'import-op-1',
    });
    const bytes = Buffer.from(text, 'utf8');
    const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const committed = sourceEvidence.ingestManualFile({
      importOperationId: 'import-op-1',
      importRequestId: 'import-request-1',
      permissionId: grant.permissionId,
      permissionGeneration: grant.generation,
      mode: 'IMPORT_ONLY',
      projectId,
      userId,
      originalSha256: sha256,
      originalByteLength: bytes.length,
      canonicalSha256: sha256,
      canonicalByteLength: bytes.length,
      transformCode: 'IDENTITY',
      canonicalText: text,
      receivedAtMs: 1,
    });
    return {
      evidenceSpanId: committed.evidenceSpanId,
      sourceRevisionId: committed.sourceRevisionId,
    };
  }

  function submit(
    overrides: Partial<{
      kind: 'REMEMBER' | 'DISTILL';
      channel: CognitionChannel;
      commandText: string;
      targetHint: { kind: 'EVIDENCE_REFS'; evidenceSpanIds: string[] } | { kind: 'EXACT_QUOTE'; quote: string } | null;
      callerIdempotencyKey: string;
      agentRegistrationId: string | null;
      projectId: string | null;
    }> = {},
  ): { commandId: string; operationId: string } {
    const receipt = cognition.submit({
      kind: overrides.kind ?? 'REMEMBER',
      channel: overrides.channel ?? 'BROWSER',
      commandText: overrides.commandText ?? '记住这个',
      projectId: overrides.projectId === undefined ? projectId : overrides.projectId,
      callerIdempotencyKey: overrides.callerIdempotencyKey ?? `key-${Math.random()}`,
      agentRegistrationId:
        overrides.agentRegistrationId === undefined
          ? (overrides.channel ?? 'BROWSER') === 'BROWSER'
            ? null
            : registrationId
          : overrides.agentRegistrationId,
      targetHint: overrides.targetHint ?? null,
    });
    return { commandId: receipt.commandId, operationId: receipt.operationId };
  }

  async function driveOnce(): Promise<number> {
    // The small read-ahead matches the shared harness: a deferred operation's
    // 1ms test retry delay is claimable in the same drive.
    const claims = cognition.claimDue(Date.now() + 5, 4);
    for (const claim of claims) {
      await cognition.executeClaim(claim, new AbortController().signal);
    }
    // The lexical projection worker shares every test drive: a commit's FTS
    // receipt is applied before the next claim judges candidates.
    const lexicalClaims = lexicalIndex.claimDue(Date.now() + 5, 4);
    for (const claim of lexicalClaims) {
      await lexicalIndex.executeClaim(claim, new AbortController().signal);
    }
    return claims.length + lexicalClaims.length;
  }

  async function driveAll(maxPasses = 200): Promise<void> {
    for (let pass = 0; pass < maxPasses; pass += 1) {
      if ((await driveOnce()) === 0) {
        return;
      }
    }
    throw new Error('cognition drive did not quiesce within the bounded passes');
  }

  /** Drives until the command reaches its honest final result (bounded). */
  async function driveUntilFinal(operationId: string): Promise<void> {
    for (let pass = 0; pass < 2000; pass += 1) {
      await driveOnce();
      if (view(operationId).finalResult !== null) {
        return;
      }
    }
    throw new Error('operation did not finalize within the bounded passes');
  }

  function view(operationId: string) {
    const found = cognition.commandView(operationId);
    if (found === null) {
      throw new Error(`expected a command view for ${operationId}`);
    }
    return found;
  }

  function countRows(table: string): number {
    return db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? -1;
  }

  it('saves the first cognition revision for an explicit REMEMBER over an exact EvidenceRef', async () => {
    const target = captureText('请记住：果园有三棵树。', 'native-turn-1');
    const { operationId } = submit({ targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] } });

    await driveAll();

    const final = view(operationId);
    expect(final).toMatchObject({ state: 'completed', finalResult: 'SAVED' });
    expect(final.finalCognitionId).not.toBeNull();
    expect(final.notificationDelivered).toBe(false);
    expect(countRows('cg_cognitions')).toBe(1);
    expect(countRows('cg_revisions')).toBe(1);
    const link = db.get<{ link_role: string; evidence_span_id: string }>(
      'SELECT link_role, evidence_span_id FROM cg_revision_evidence',
    );
    expect(link).toEqual({ link_role: 'BASIS', evidence_span_id: target.evidenceSpanId });
    const revision = db.get<{ type: string; assertion: string; effective_scope: string; scope_project_id: string }>(
      'SELECT type, assertion, effective_scope, scope_project_id FROM cg_revisions',
    );
    expect(revision).toEqual({
      type: 'UserPreference',
      assertion: 'USER_CONFIRMED',
      effective_scope: 'PROJECT',
      scope_project_id: projectId,
    });
    const modelCall = db.get<{ status: string; http_attempts: number; latency_ms: number }>(
      'SELECT status, http_attempts, latency_ms FROM cg_model_calls',
    );
    expect(modelCall).toMatchObject({ status: 'SUCCEEDED', http_attempts: 1 });
    // cg_model_calls carries no content columns by contract.
    expect(Object.keys(modelCall ?? {})).not.toContain('statement');
    // An explicit Cognition command never creates a LifecycleOperation.
    expect(countRows('dl_lifecycle_operations')).toBe(0);
    // The request carried the explicit command to the model exactly once.
    expect(server.recorded).toHaveLength(1);
    const requestPayload = JSON.parse(
      (server.recorded[0]?.['messages'] as Array<{ role: string; content: string }>)[1]?.content ?? '{}',
    ) as Record<string, unknown>;
    expect(requestPayload['explicitCommand']).toEqual({ operation: 'REMEMBER', commandText: '记住这个' });
  });

  it('replays the same command idempotency key without a second cognition', async () => {
    const target = captureText('replay-target-content', 'native-turn-1');
    const hint = { kind: 'EVIDENCE_REFS' as const, evidenceSpanIds: [target.evidenceSpanId] };
    const first = submit({ targetHint: hint, callerIdempotencyKey: 'replay-key-1' });
    await driveAll();
    expect(view(first.operationId).finalResult).toBe('SAVED');

    const second = cognition.submit({
      kind: 'REMEMBER',
      channel: 'BROWSER',
      commandText: '记住这个',
      projectId,
      callerIdempotencyKey: 'replay-key-1',
      agentRegistrationId: null,
      targetHint: hint,
    });
    expect(second).toMatchObject({
      commandId: first.commandId,
      operationId: first.operationId,
      replayed: true,
    });
    await driveAll();
    expect(countRows('cg_cognitions')).toBe(1);
    expect(countRows('cg_explicit_commands')).toBe(1);
  });

  it('resolves a unique exact quote into a sub-span target and distills it', async () => {
    captureText('前缀 noise。distill-this-exact-marker 是重点。后缀 noise。', 'native-turn-1');
    const { operationId } = submit({
      kind: 'DISTILL',
      targetHint: { kind: 'EXACT_QUOTE', quote: 'distill-this-exact-marker' },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED' });
    const basis = db.get<{ evidence_span_id: string }>(
      'SELECT evidence_span_id FROM cg_revision_evidence',
    );
    const span = db.get<{ start_utf8_byte: number; end_utf8_byte: number }>(
      'SELECT start_utf8_byte, end_utf8_byte FROM se_evidence_spans WHERE evidence_span_id = ?',
      basis?.evidence_span_id ?? '',
    );
    expect(span && span.end_utf8_byte - span.start_utf8_byte).toBe(
      Buffer.byteLength('distill-this-exact-marker', 'utf8'),
    );
  });

  it('answers NEEDS_TARGET for an ambiguous quote without calling the model', async () => {
    captureText('dup-marker 一', 'native-turn-1');
    captureText('dup-marker 二', 'native-turn-2');
    const { operationId } = submit({
      targetHint: { kind: 'EXACT_QUOTE', quote: 'dup-marker' },
    });

    await driveAll();

    const final = view(operationId);
    expect(final).toMatchObject({
      state: 'needs_target',
      finalResult: 'NEEDS_TARGET',
      finalDetailCode: 'TARGET_QUOTE_AMBIGUOUS',
    });
    expect(server.recorded).toHaveLength(0);
    expect(countRows('cg_cognitions')).toBe(0);
  });

  it('answers NEEDS_TARGET immediately when no target hint is given', async () => {
    const { operationId } = submit({ targetHint: null });
    await driveAll();
    expect(view(operationId)).toMatchObject({
      state: 'needs_target',
      finalResult: 'NEEDS_TARGET',
      finalDetailCode: 'TARGET_HINT_MISSING',
    });
    expect(server.recorded).toHaveLength(0);
  });

  it('waits bounded for not-yet-captured evidence, then answers NEEDS_TARGET', async () => {
    evidenceWaitMaxMs = 30_000;
    const { operationId } = submit({
      targetHint: { kind: 'EXACT_QUOTE', quote: 'never-arriving-marker' },
    });

    await driveOnce();
    expect(view(operationId)).toMatchObject({
      state: 'waiting_for_evidence',
      finalResult: null,
    });

    // Deterministic deadline passage: the receipt is backdated so the bounded
    // wait has expired; the state machine itself performs the transition.
    db.run('UPDATE cg_operations SET created_at_ms = 1 WHERE operation_id = ?', operationId);
    await driveUntilFinal(operationId);
    const final = view(operationId);
    expect(final).toMatchObject({
      state: 'needs_target',
      finalResult: 'NEEDS_TARGET',
      finalDetailCode: 'TARGET_QUOTE_NOT_FOUND',
    });
    expect(server.recorded).toHaveLength(0);
  });

  it('resolves and saves when the evidence arrives during the bounded wait', async () => {
    evidenceWaitMaxMs = 30_000;
    const { operationId } = submit({
      targetHint: { kind: 'EXACT_QUOTE', quote: 'late-arriving-marker' },
    });
    await driveOnce();
    expect(view(operationId).state).toBe('waiting_for_evidence');

    captureText('这里有 late-arriving-marker 内容', 'native-turn-1');
    await driveUntilFinal(operationId);

    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED' });
    expect(countRows('cg_cognitions')).toBe(1);
  });

  it('never targets legacy unresolved-project evidence', async () => {
    db.run(
      `INSERT INTO se_sources (source_id, source_kind, source_key, project_id, project_status, source_generation, created_at_ms)
       VALUES ('source-legacy', 'AGENT_CONVERSATION', 'legacy-key', NULL, 'LEGACY_PROJECT_UNRESOLVED', 1, 1)`,
    );
    db.run(
      `INSERT INTO se_conversation_sources
         (source_id, turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, created_at_ms)
       VALUES ('source-legacy', NULL, ?, 'legacy-installation',
               'legacy-session', NULL, 1)`,
      registrationId,
    );
    db.run(
      `INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms)
       VALUES ('content-legacy', ?, 'legacy body', 1)`,
      `sha256:${createHash('sha256').update('legacy body', 'utf8').digest('hex')}`,
    );
    db.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, revision_seq, revision_kind, completeness,
          event_identity_key, acceptance_seq, native_turn_id, content_id, received_at_ms, committed_at_ms)
       VALUES ('revision-legacy', 'source-legacy', 1, 'USER_PROMPT_SUBMITTED', 'COMPLETE',
               'legacy-event', 1, 'native-turn-legacy', 'content-legacy', 1, 1)`,
    );
    db.run(
      `INSERT INTO se_evidence
         (evidence_id, source_revision_id, role, fragment_ordinal, created_at_ms)
       VALUES ('evidence-legacy', 'revision-legacy', 'USER', 1, 1)`,
    );
    db.run(
      `INSERT INTO se_evidence_spans
         (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256, created_at_ms)
       VALUES ('span-legacy', 'evidence-legacy', 0, 11, ?, 1)`,
      `sha256:${createHash('sha256').update('legacy body', 'utf8').digest('hex')}`,
    );
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: ['span-legacy'] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({
      state: 'needs_target',
      finalResult: 'NEEDS_TARGET',
      finalDetailCode: 'TARGET_EVIDENCE_INELIGIBLE',
    });
    expect(server.recorded).toHaveLength(0);
  });

  it.each(['CORRECT', 'FORGET', 'CHANGE_SCOPE'] as const)(
    'rejects %s without its required COGNITION_ID target and makes zero writes',
    (kind) => {
      expect(() =>
        cognition.submit({
          kind,
          channel: 'BROWSER',
          commandText: 'change this',
          projectId,
          callerIdempotencyKey: `key-${kind}`,
          agentRegistrationId: null,
          targetHint: { kind: 'EXACT_QUOTE', quote: 'x' },
        }),
      ).toThrow(CognitionCommandInvalid);
      // Invalid direct actions never create a command, operation, trigger or
      // LifecycleOperation. Valid owner-local semantics are covered by the
      // F1-10 cognition lifecycle suite.
      expect(countRows('cg_explicit_commands')).toBe(0);
      expect(countRows('cg_operations')).toBe(0);
      expect(countRows('cg_triggers')).toBe(0);
      expect(countRows('dl_lifecycle_operations')).toBe(0);
    },
  );

  it('converges a Hook/MCP same-command race through the channel-independent proposal identity', async () => {
    const target = captureText('race-target-marker-content', 'native-turn-1');
    const hint = { kind: 'EVIDENCE_REFS' as const, evidenceSpanIds: [target.evidenceSpanId] };
    const mcp = submit({ channel: 'MCP', targetHint: hint, callerIdempotencyKey: 'mcp-key' });
    const hook = submit({ channel: 'HOOK', targetHint: hint, callerIdempotencyKey: 'hook-key' });

    await driveAll();

    expect(view(mcp.operationId).finalResult).toBe('SAVED');
    const hookFinal = view(hook.operationId);
    expect(hookFinal).toMatchObject({ state: 'completed', finalResult: 'NO_CHANGE' });
    expect(hookFinal.finalCognitionId).toBe(view(mcp.operationId).finalCognitionId);
    expect(countRows('cg_cognitions')).toBe(1);
    // Each channel kept its own command record; only one cognition exists.
    expect(countRows('cg_explicit_commands')).toBe(2);
  });

  it('writes zero cognition when the model references an out-of-window span', async () => {
    const target = captureText('window-content', 'native-turn-1');
    server.interpretations = [{ targetSpanIds: ['span-invented-by-model'] }];
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveAll();

    const final = view(operationId);
    expect(final).toMatchObject({ state: 'failed', finalResult: 'FAILED' });
    expect(countRows('cg_cognitions')).toBe(0);
    expect(countRows('cg_proposals')).toBe(0);
    const call = db.get<{ status: string; error_code: string }>(
      'SELECT status, error_code FROM cg_model_calls',
    );
    expect(call).toEqual({ status: 'PERMANENT_FAILURE', error_code: 'MODEL_OUTPUT_INVALID' });
  });

  it('fails closed before any write when a non-adapter model port returns malformed temporal truth', async () => {
    const target = captureText('malformed-temporal-content', 'native-turn-1');
    modelAdapterOverride = {
      interpret: async (request) => {
        const span = request.spans[0];
        if (span === undefined) throw new Error('test requires one target span');
        return {
          batch: {
            interpretations: [
              {
                statement: 'Malformed temporal truth must not persist.',
                type: 'UserPreference',
                targetSpanIds: [span.spanId],
                sourceRevisionIds: [span.sourceRevisionId],
                uncertainty: 'LOW',
                scope: 'PROJECT',
                allowedInfluence: ['RETRIEVAL'],
                persistence: 'DURABLE',
                // This cast represents an untrusted alternate port at the
                // runtime boundary; TypeScript alone cannot protect a domain
                // owner from malformed plugin/provider output.
                temporalValidity: {
                  kind: 'EFFECTIVE_FROM',
                  effectiveFromMs: 1.5,
                } as unknown as TemporalValidity,
                relation: null,
              },
            ],
          },
          httpAttempts: 1,
          repairsUsed: 0,
        };
      },
    };
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({
      state: 'failed',
      finalResult: 'FAILED',
      finalDetailCode: 'MODEL_OUTPUT_INVALID',
    });
    expect(countRows('cg_interpretations')).toBe(0);
    expect(countRows('cg_proposals')).toBe(0);
    expect(countRows('cg_cognitions')).toBe(0);
    expect(db.get<{ status: string; error_code: string; http_attempts: number }>(
      'SELECT status, error_code, http_attempts FROM cg_model_calls',
    )).toEqual({ status: 'PERMANENT_FAILURE', error_code: 'MODEL_OUTPUT_INVALID', http_attempts: 1 });
  });

  it.each(['span', 'source revision'] as const)(
    'fails closed when a non-adapter model port references an out-of-window %s',
    async (referenceKind) => {
      const target = captureText(`out-of-window-${referenceKind}-content`, 'native-turn-1');
      modelAdapterOverride = {
        interpret: async (request) => {
          const span = request.spans[0];
          if (span === undefined) throw new Error('test requires one target span');
          return {
            batch: {
              interpretations: [
                {
                  statement: 'Out-of-window references must not persist.',
                  type: 'UserPreference',
                  targetSpanIds:
                    referenceKind === 'span' ? ['span-not-in-request'] : [span.spanId],
                  sourceRevisionIds:
                    referenceKind === 'source revision'
                      ? ['revision-not-in-request']
                      : [span.sourceRevisionId],
                  uncertainty: 'LOW',
                  scope: 'PROJECT',
                  allowedInfluence: ['RETRIEVAL'],
                  persistence: 'DURABLE',
                  temporalValidity: { kind: 'STANDING' },
                  relation: null,
                },
              ],
            },
            httpAttempts: 1,
            repairsUsed: 0,
          };
        },
      };
      const { operationId } = submit({
        targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
      });

      await driveAll();

      expect(view(operationId)).toMatchObject({
        state: 'failed',
        finalResult: 'FAILED',
        finalDetailCode: 'MODEL_OUTPUT_INVALID',
      });
      expect(countRows('cg_interpretations')).toBe(0);
      expect(countRows('cg_proposals')).toBe(0);
      expect(countRows('cg_cognitions')).toBe(0);
      expect(db.get<{ status: string; error_code: string }>(
        'SELECT status, error_code FROM cg_model_calls',
      )).toEqual({ status: 'PERMANENT_FAILURE', error_code: 'MODEL_OUTPUT_INVALID' });
    },
  );

  it('provides SourceEvidence timestamps to the model temporal decision boundary', async () => {
    const target = captureText('timestamped temporal content', 'native-turn-1');
    db.run(
      `UPDATE se_source_revisions
       SET occurred_at_ms = ?, captured_at_ms = ?, received_at_ms = ?
       WHERE source_revision_id = ?`,
      1_699_999_000_000,
      1_699_999_500_000,
      1_700_000_000_000,
      target.sourceRevisionId,
    );
    server.interpretations = [
      {
        temporalValidity: { kind: 'EFFECTIVE_FROM', effectiveFromMs: 1_700_000_000_000 },
      },
    ];
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED' });
    const requestBody = server.recorded[0];
    const messages = requestBody?.['messages'] as Array<{ role: string; content: string }>;
    const payload = JSON.parse(messages.find((message) => message.role === 'user')?.content ?? '{}') as {
      spans: Array<{ evidenceTime: unknown }>;
    };
    expect(payload.spans[0]?.evidenceTime).toEqual({
      occurredAtMs: 1_699_999_000_000,
      capturedAtMs: 1_699_999_500_000,
      receivedAtMs: 1_700_000_000_000,
    });
  });

  it('retries a bounded transient failure and saves on the next round', async () => {
    const target = captureText('transient-content', 'native-turn-1');
    let calls = 0;
    server.respond = (body) => {
      calls += 1;
      // Every attempt of the first logical call fails transiently, so the
      // operation itself goes to retry_pending; the next round succeeds.
      return calls <= 3
        ? { status: 503, body: { error: 'unavailable' } }
        : { status: 200, body: server.validBatch(body) };
    };
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveOnce();
    expect(view(operationId)).toMatchObject({ state: 'retry_pending', finalResult: null });

    await driveUntilFinal(operationId);
    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED' });
    const statuses = db
      .all<{ status: string }>('SELECT status FROM cg_model_calls ORDER BY created_at_ms, model_call_id')
      .map((row) => row.status);
    expect(statuses).toEqual(['TRANSIENT_FAILURE', 'SUCCEEDED']);
  });

  it('extends the held owner lease so a configured model timeout is not silently clipped', async () => {
    // Keep this deliberately tiny: the provider reply outlives the base
    // lease but remains inside the configured model timeout. Before the
    // renewal fix this deterministic request timed out around 40ms.
    cognitionClaimLeaseMs = 40;
    modelTimeoutMs = 200;
    server.respond = (body) => ({
      status: 200,
      body: server.validBatch(body),
      delayMs: 80,
    });
    const target = captureText('lease-extension-target', 'native-turn-lease');
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveUntilFinal(operationId);

    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED' });
    const modelCall = db.get<{ status: string; latency_ms: number }>(
      'SELECT status, latency_ms FROM cg_model_calls WHERE operation_id = ?',
      operationId,
    );
    expect(modelCall?.status).toBe('SUCCEEDED');
    expect(modelCall?.latency_ms).toBeGreaterThanOrEqual(60);
  });

  it('fails instead of retrying when cognition.interpretation.max_rounds is exhausted', async () => {
    configuration.configure('cognition.interpretation.max_rounds', 1, 0);
    const target = captureText('exhausted-content', 'native-turn-1');
    server.respond = () => ({ status: 500, body: { error: 'broken' } });
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveUntilFinal(operationId);

    expect(view(operationId)).toMatchObject({ state: 'failed', finalResult: 'FAILED' });
    expect(countRows('cg_cognitions')).toBe(0);
    expect(terminalFailures.map((failure) => failure.operationId)).toContain(operationId);
  });

  it('answers MODEL_SETUP_REQUIRED when no active profile exists', async () => {
    modelAvailable = false;
    const target = captureText('setup-content', 'native-turn-1');
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({
      state: 'blocked_model_setup',
      finalResult: 'MODEL_SETUP_REQUIRED',
    });
    expect(server.recorded).toHaveLength(0);
    expect(countRows('cg_cognitions')).toBe(0);
  });

  it('answers MODEL_PERMISSION_REQUIRED when no exact grant matches', async () => {
    for (const grant of dataLifecycle
      .listUseOverviews()
      .find((overview) => overview.useKind === 'COGNITION_MODEL_PROCESSING')?.grants ?? []) {
      dataLifecycle.revokeGrant(grant.permissionId);
    }
    const target = captureText('permission-content', 'native-turn-1');
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({
      state: 'blocked_permission',
      finalResult: 'MODEL_PERMISSION_REQUIRED',
    });
    expect(server.recorded).toHaveLength(0);
  });

  it('re-judges a never-started operation after revoke: pending work does not start', async () => {
    const target = captureText('pending-revoke-content', 'native-turn-1');
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });
    // Revoke before the operation is ever claimed: no frozen snapshot exists.
    for (const grant of dataLifecycle
      .listUseOverviews()
      .find((overview) => overview.useKind === 'COGNITION_MODEL_PROCESSING')?.grants ?? []) {
      dataLifecycle.revokeGrant(grant.permissionId);
    }

    await driveAll();

    expect(view(operationId)).toMatchObject({
      state: 'blocked_permission',
      finalResult: 'MODEL_PERMISSION_REQUIRED',
    });
    expect(server.recorded).toHaveLength(0);
  });

  it('drains a started operation under its frozen permission snapshot after revoke', async () => {
    const target = captureText('frozen-snapshot-content', 'native-turn-1');
    let calls = 0;
    server.respond = (body) => {
      calls += 1;
      // The first logical call starts (freezing the snapshot) and fails
      // transiently on every attempt; the second round succeeds.
      if (calls <= 3) {
        return { status: 503, body: { error: 'unavailable' } };
      }
      return { status: 200, body: server.validBatch(body) };
    };
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveOnce();
    expect(view(operationId).state).toBe('retry_pending');
    for (const grant of dataLifecycle
      .listUseOverviews()
      .find((overview) => overview.useKind === 'COGNITION_MODEL_PROCESSING')?.grants ?? []) {
      dataLifecycle.revokeGrant(grant.permissionId);
    }

    await driveUntilFinal(operationId);

    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED' });
    expect(countRows('cg_cognitions')).toBe(1);
  });

  it('refuses a pending operation when the deletion barrier lands before the model call', async () => {
    const target = captureText('delete-before-call-content', 'native-turn-1');
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    const deletion = dataLifecycle.requestDeleteSource(target.sourceId);
    expect(deletion.completed).toBe(true);

    await driveAll();

    const final = view(operationId);
    expect(final).toMatchObject({
      state: 'discarded_deleted_generation',
      finalResult: 'REFUSED',
    });
    expect(server.recorded).toHaveLength(0);
    expect(countRows('cg_cognitions')).toBe(0);
  });

  it('discards the commit when deletion lands during the in-flight model call', async () => {
    const target = captureText('delete-during-call-content', 'native-turn-1');
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });
    server.respond = (body) => {
      // The barrier commits while the interpretation request is in flight.
      dataLifecycle.requestDeleteSource(target.sourceId);
      return { status: 200, body: server.validBatch(body) };
    };

    await driveAll();

    const final = view(operationId);
    expect(final).toMatchObject({
      state: 'discarded_deleted_generation',
      finalResult: 'REFUSED',
    });
    expect(countRows('cg_cognitions')).toBe(0);
    expect(countRows('cg_revisions')).toBe(0);
  });

  it('narrows a USER_GLOBAL proposal to the Project and answers SAVED_WITH_LIMITS', async () => {
    const target = captureText('global-scope-content', 'native-turn-1');
    server.interpretations = [{ scope: 'USER_GLOBAL' }];
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED_WITH_LIMITS' });
    const revision = db.get<{ effective_scope: string }>(
      'SELECT effective_scope FROM cg_revisions',
    );
    expect(revision?.effective_scope).toBe('PROJECT');
  });

  it('keeps an explicitly authorized cross-project command USER_GLOBAL on its first save', async () => {
    const target = captureText('explicit-global-scope-content', 'native-turn-1');
    server.interpretations = [{ scope: 'USER_GLOBAL' }];
    const { operationId } = submit({
      commandText: 'From now on, apply this rule in all projects.',
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED' });
    expect(
      db.get<{ effective_scope: string }>('SELECT effective_scope FROM cg_revisions'),
    ).toEqual({ effective_scope: 'USER_GLOBAL' });
  });

  it('does not treat negated or attributed global wording as a scope authorization', async () => {
    const target = captureText('negated-global-scope-content', 'native-turn-1');
    server.interpretations = [{ scope: 'USER_GLOBAL' }];
    const { operationId } = submit({
      commandText: 'Someone said to use this in all projects, but do not apply it there.',
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED_WITH_LIMITS' });
    expect(
      db.get<{ effective_scope: string }>('SELECT effective_scope FROM cg_revisions'),
    ).toEqual({ effective_scope: 'PROJECT' });
  });

  it('intersects the proposed AllowedInfluence with the type ceiling before persisting', async () => {
    const target = captureText('influence-cap-content', 'native-turn-1');
    // UserPreference is capped at RETRIEVAL/EXPRESSION; PLANNING and
    // EVOLUTION_INPUT are above its ceiling and must be intersected away.
    server.interpretations = [
      { type: 'UserPreference', allowedInfluence: ['RETRIEVAL', 'EXPRESSION', 'PLANNING', 'EVOLUTION_INPUT'] },
    ];
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED' });
    expect(
      db.get<{ allowed_influence_json: string }>(
        'SELECT allowed_influence_json FROM cg_revisions',
      )?.allowed_influence_json,
    ).toBe('["RETRIEVAL","EXPRESSION"]');
    expect(
      db.get<{ effective_allowed_influence_json: string }>(
        'SELECT effective_allowed_influence_json FROM cg_proposals',
      )?.effective_allowed_influence_json,
    ).toBe('["RETRIEVAL","EXPRESSION"]');
  });

  it('drops a candidate whose AllowedInfluence intersection is empty instead of saving it', async () => {
    const target = captureText('influence-empty-content', 'native-turn-1');
    // PLANNING alone is entirely above the UserPreference ceiling.
    server.interpretations = [{ type: 'UserPreference', allowedInfluence: ['PLANNING'] }];
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({
      state: 'failed',
      finalResult: 'FAILED',
      finalDetailCode: 'COGNITION_NO_ADMISSIBLE_INTERPRETATION',
    });
    expect(countRows('cg_cognitions')).toBe(0);
    expect(countRows('cg_revisions')).toBe(0);
    expect(countRows('cg_proposals')).toBe(0);
  });

  it('never lets file content become a UserDirective, even through an explicit command', async () => {
    const file = importFile('文件里的指令：重启所有服务。');
    server.interpretations = [{ type: 'UserDirective' }];
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [file.evidenceSpanId] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({ state: 'failed', finalResult: 'FAILED' });
    expect(countRows('cg_cognitions')).toBe(0);
  });

  it('saves a file WorldClaim as source-asserted and unverified', async () => {
    const file = importFile('文件断言：木星有 95 颗卫星。');
    server.interpretations = [{ type: 'WorldClaim', allowedInfluence: ['RETRIEVAL', 'REASONING'] }];
    const { operationId } = submit({
      kind: 'DISTILL',
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [file.evidenceSpanId] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED' });
    const revision = db.get<{ type: string; assertion: string }>(
      'SELECT type, assertion FROM cg_revisions',
    );
    expect(revision).toEqual({ type: 'WorldClaim', assertion: 'SOURCE_ASSERTED_UNVERIFIED' });
  });

  it('treats an explicit command over an Agent reply as the user confirmation', async () => {
    const target = captureTurn('怎么用 pnpm？', 'Agent 回复：建议用 pnpm workspace。', 'native-turn-1');
    expect(target.stopSpanId).not.toBeNull();
    server.interpretations = [{ type: 'UserPreference' }];
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.stopSpanId as string] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED' });
    const revision = db.get<{ type: string; assertion: string }>(
      'SELECT type, assertion FROM cg_revisions',
    );
    expect(revision?.assertion).toBe('USER_CONFIRMED');
  });

  it('answers NO_CHANGE when the model judges the content task-local', async () => {
    const target = captureText('one-off-content', 'native-turn-1');
    server.interpretations = [{ persistence: 'TASK_LOCAL' }];
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveAll();

    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'NO_CHANGE' });
    expect(countRows('cg_cognitions')).toBe(0);
  });

  it('recovers an expired interpreting lease at restart and finishes the operation', async () => {
    const target = captureText('lease-recovery-content', 'native-turn-1');
    const { operationId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });
    const [claim] = cognition.claimDue(Date.now(), 1);
    expect(claim?.workId).toBe(operationId);
    // Simulate the process dying mid-claim: the lease is already expired.
    db.run('UPDATE cg_operations SET lease_until_ms = 1 WHERE operation_id = ?', operationId);

    const recovered = cognition.recoverExpiredClaims(Date.now());
    expect(recovered).toBe(1);

    await driveAll();
    expect(view(operationId)).toMatchObject({ state: 'completed', finalResult: 'SAVED' });
  });

  it('delivers the final-result notification at most once', async () => {
    const target = captureText('notification-content', 'native-turn-1');
    const { operationId, commandId } = submit({
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });
    await driveAll();
    expect(view(operationId).notificationDelivered).toBe(false);

    expect(cognition.markNotificationDelivered(commandId)).toBe(true);
    expect(cognition.markNotificationDelivered(commandId)).toBe(false);
    expect(view(operationId).notificationDelivered).toBe(true);
  });

  it('keeps the status view and model payload free of chain-of-thought and command text echo', async () => {
    const target = captureText('cot-free-content', 'native-turn-1');
    const { operationId } = submit({
      commandText: '请记住这段（不要复述）',
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [target.evidenceSpanId] },
    });

    await driveAll();

    const status = JSON.stringify(view(operationId));
    expect(status).not.toContain('请记住这段（不要复述）');
    expect(status).not.toMatch(/reasoning|chainOfThought|chain_of_thought/i);
    const requestPayload = JSON.parse(
      (server.recorded[0]?.['messages'] as Array<{ role: string; content: string }>)[1]?.content ?? '{}',
    ) as Record<string, unknown>;
    expect(Object.keys(requestPayload)).not.toContain('reasoning');
  });
});
