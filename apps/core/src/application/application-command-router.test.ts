import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteConnectorTurnRepository } from '../adapters/sqlite/connector-turn-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { OpenAiCompatibleCognitionModelAdapter } from '../adapters/cognition-model/openai-compatible-adapter.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { ConnectorTurns } from '../modules/connector-turn/connector-turn.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { Cognition, CognitionConfiguration } from '../modules/cognition/cognition.js';
import { DistillationConfiguration } from '../modules/cognition/distillation-configuration.js';
import { SqliteCognitionLexicalStore } from '../support/lexical-index/cognition-lexical-store.js';
import { CognitionLexicalIndex } from '../support/lexical-index/cognition-lexical-index.js';
import { ApplicationCommandRouter } from './application-command-router.js';

/**
 * F1-05: the unified entry. Browser and MCP funnel through the same
 * Cognition.submit with the same interactive wait; the model side is the
 * real F1-04 adapter against a local contract server.
 */
describe('ApplicationCommandRouter (F1-05 unified explicit entry)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let server: Server | null;
  let baseUrl: string;
  let recordedRequests: Array<Record<string, unknown>>;
  let userControl: UserControl;
  let dataLifecycle: DataLifecycle;
  let sourceEvidence: SourceEvidence;
  let turns: ConnectorTurns;
  let cognition: Cognition;
  let lexicalIndex: CognitionLexicalIndex;
  let router: ApplicationCommandRouter;
  let userId: string;
  let projectId: string;
  let registrationId: string;
  let modelAvailable: boolean;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-command-router-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    recordedRequests = [];
    server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        recordedRequests.push(body);
        const messages = body['messages'] as Array<{ role: string; content: string }>;
        const userPayload = JSON.parse(
          messages.find((message) => message.role === 'user')?.content ?? '{}',
        ) as { spans: Array<{ spanId: string; sourceRevisionId: string }> };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'chatcmpl-contract',
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    interpretations: [
                      {
                        statement: 'Synthetic router contract statement.',
                        type: 'UserPreference',
                        targetSpanIds: userPayload.spans.map((span) => span.spanId),
                        sourceRevisionIds: [
                          ...new Set(userPayload.spans.map((span) => span.sourceRevisionId)),
                        ],
                        uncertainty: 'LOW',
                        scope: 'PROJECT',
                        allowedInfluence: ['RETRIEVAL'],
                        persistence: 'DURABLE',
                        temporalValidity: { kind: 'STANDING' },
                        relation: null,
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolveListen) => {
      server?.listen(0, '127.0.0.1', resolveListen);
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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
    modelAvailable = true;
    const lexicalStore = new SqliteCognitionLexicalStore(db);
    lexicalIndex = new CognitionLexicalIndex({
      store: lexicalStore,
      projectionSource: () => cognition,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 30_000,
    });
    cognition = new Cognition({
      repository: new SqliteCognitionRepository(db),
      sourceEvidence,
      dataLifecycle,
      modelResolver: () =>
        Promise.resolve(
          modelAvailable
            ? {
                adapter: new OpenAiCompatibleCognitionModelAdapter({
                  endpointUrl: `${baseUrl}/v1/chat/completions`,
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
      configuration: new CognitionConfiguration(new SqliteConfigurationRepository(db)),
      distillation: new DistillationConfiguration({
        configurationStore: new SqliteConfigurationRepository(db),
        activeModelBudgets: () =>
          modelAvailable ? { inputBudgetTokens: 4096, outputBudgetTokens: 1024 } : null,
      }),
      relationCandidates: lexicalIndex,
      lexicalReceipts: lexicalStore,
      userId: () => userId,
      modelTimeoutMs: () => 5_000,
      evidenceWaitMaxMs: () => 30_000,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 30_000,
    });
    router = new ApplicationCommandRouter({ cognition, userControl, interactiveBudgetMs: 8_000 });
    dataLifecycle.grantScopedUse({
      useKind: 'COGNITION_MODEL_PROCESSING',
      userId,
      projectId,
      processingLocation: 'LOCAL',
      providerId: 'profile-1',
      profileGeneration: 1,
    });
  });

  afterEach(async () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolveClose) => server?.close(() => resolveClose()));
  });

  /** The lexical projection lane drive, exactly what the runner does in production. */
  async function drainLexical(): Promise<void> {
    for (const claim of lexicalIndex.claimDue(Date.now(), 8)) {
      await lexicalIndex.executeClaim(claim, new AbortController().signal);
    }
  }

  function captureText(payload: string, nativeTurnId: string): string {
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
    return sourceEvidence.captureConversation({
      turnId: turn.turnId,
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId,
      projectId,
      eventIdentityKey: `event-${nativeTurnId}`,
      acceptanceSeq: 1,
      agentSessionGeneration: 1,
      eventKind: 'USER_PROMPT_SUBMITTED',
      payload,
      payloadSha256: `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`,
      stopCycle: null,
      stopHookActive: null,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      occurredAtMs: null,
      capturedAtMs: 1,
      receivedAtMs: 1,
    }).evidenceSpanId;
  }

  it('drives a browser command to its honest FINAL within the interactive budget', async () => {
    const spanId = captureText('router-browser-marker', 'native-turn-1');
    const outcome = await router.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: '记住这个',
      projectId,
      callerIdempotencyKey: 'browser-key-1',
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [spanId] },
    });

    expect(outcome).toMatchObject({
      outcome: 'FINAL',
      finalResult: 'SAVED',
      userAction: null,
    });
    expect(outcome.cognitionId).not.toBeNull();
    // The synchronous response was the one proactive delivery of this final.
    const status = router.browserCommandStatus(outcome.operationId, projectId);
    expect(status).toMatchObject({ outcome: 'FINAL', finalResult: 'SAVED' });
    expect(
      db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM cg_explicit_commands WHERE notification_delivered_at_ms IS NOT NULL',
      )?.n,
    ).toBe(1);
  });

  it('resolves the MCP cwd project hint by the Core and drives to FINAL', async () => {
    userControl.setAgentDefaultProject(registrationId, projectId);
    const spanId = captureText('router-mcp-marker', 'native-turn-1');
    const outcome = await router.submitConnectorCommand({
      kind: 'DISTILL',
      commandText: '提炼这段',
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      projectCwdHint: '/Users/test/work/alpha',
      callerIdempotencyKey: 'mcp-key-1',
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [spanId] },
    });

    expect(outcome).toMatchObject({ outcome: 'FINAL', finalResult: 'SAVED' });
    const status = router.connectorCommandStatus(outcome.operationId, registrationId);
    expect(status).toMatchObject({ outcome: 'FINAL', finalResult: 'SAVED' });
  });

  it('terminates an MCP command with an unresolvable project hint as NEEDS_SCOPE', async () => {
    const outcome = await router.submitConnectorCommand({
      kind: 'REMEMBER',
      commandText: '记住刚才那段',
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      projectCwdHint: '/Users/test/nowhere-mapped',
      callerIdempotencyKey: 'mcp-key-2',
      targetHint: { kind: 'EXACT_QUOTE', quote: 'anything' },
    });

    expect(outcome).toMatchObject({
      outcome: 'FINAL',
      finalResult: 'NEEDS_SCOPE',
      userAction: { zh: expect.any(String), en: expect.any(String) },
    });
    expect(recordedRequests).toHaveLength(0);
    // The honest receipt is persisted; replaying the same key converges to it.
    const replay = await router.submitConnectorCommand({
      kind: 'REMEMBER',
      commandText: '记住刚才那段',
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      projectCwdHint: '/Users/test/nowhere-mapped',
      callerIdempotencyKey: 'mcp-key-2',
      targetHint: { kind: 'EXACT_QUOTE', quote: 'anything' },
    });
    expect(replay.operationId).toBe(outcome.operationId);
    expect(replay.finalResult).toBe('NEEDS_SCOPE');
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_explicit_commands')?.n,
    ).toBe(1);
  });

  it('routes a direct FORGET to Cognition without a model call or LifecycleOperation', async () => {
    const spanId = captureText('router-direct-forget-marker', 'native-turn-forget');
    const seeded = await router.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: '记住这个可撤回的偏好',
      projectId,
      callerIdempotencyKey: 'browser-key-direct-seed',
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [spanId] },
    });
    if (seeded.cognitionId === null) {
      throw new Error('seed command did not create a cognition');
    }
    const modelCallsBeforeForget = recordedRequests.length;

    const forgotten = await router.submitBrowserCommand({
      kind: 'FORGET',
      commandText: '忘掉这个',
      projectId,
      callerIdempotencyKey: 'browser-key-forget',
      targetHint: { kind: 'COGNITION_ID', cognitionId: seeded.cognitionId },
    });

    expect(forgotten).toMatchObject({
      outcome: 'FINAL',
      finalResult: 'SAVED',
      cognitionId: seeded.cognitionId,
    });
    expect(
      db.get<{ lifecycle: string }>(
        'SELECT lifecycle FROM cg_cognitions WHERE cognition_id = ?',
        seeded.cognitionId,
      ),
    ).toEqual({ lifecycle: 'WITHDRAWN' });
    expect(recordedRequests).toHaveLength(modelCallsBeforeForget);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_explicit_commands')?.n).toBe(2);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_operations')?.n).toBe(2);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_lifecycle_operations')?.n).toBe(0);
  });

  it('reports PROCESSING when the target cannot resolve inside the budget', async () => {
    router = new ApplicationCommandRouter({ cognition, userControl, interactiveBudgetMs: 1 });
    const outcome = await router.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: '记住这个',
      projectId,
      callerIdempotencyKey: 'browser-key-waiting',
      targetHint: { kind: 'EXACT_QUOTE', quote: 'not-captured-yet-marker' },
    });

    expect(outcome).toMatchObject({
      outcome: 'PROCESSING',
      finalResult: null,
      cognitionId: null,
    });
    // Nothing was falsely reported saved; the lane finishes it honestly later.
    expect(recordedRequests).toHaveLength(0);
    expect(
      db.get<{ state: string }>(
        'SELECT state FROM cg_operations WHERE operation_id = ?',
        outcome.operationId,
      )?.state,
    ).not.toBe('completed');
  });

  it('converges the same command across browser and MCP into one cognition', async () => {
    const spanId = captureText('cross-channel-marker', 'native-turn-1');
    const hint = { kind: 'EVIDENCE_REFS' as const, evidenceSpanIds: [spanId] };
    const browser = await router.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: '记住这个',
      projectId,
      callerIdempotencyKey: 'browser-key-race',
      targetHint: hint,
    });
    // The MAINTENANCE lane applies the commit's lexical receipt; in this
    // test the drive is explicit, exactly like the lane timer in production.
    await drainLexical();
    userControl.setAgentDefaultProject(registrationId, projectId);
    const mcp = await router.submitConnectorCommand({
      kind: 'REMEMBER',
      commandText: '记住这个',
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      projectCwdHint: '/Users/test/work/alpha',
      callerIdempotencyKey: 'mcp-key-race',
      targetHint: hint,
    });

    expect(browser.finalResult).toBe('SAVED');
    expect(mcp).toMatchObject({ outcome: 'FINAL', finalResult: 'NO_CHANGE' });
    expect(mcp.cognitionId).toBe(browser.cognitionId);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_cognitions')?.n).toBe(1);
  });

  it('scopes the MCP status to the calling Agent registration', async () => {
    userControl.setAgentDefaultProject(registrationId, projectId);
    const outcome = await router.submitConnectorCommand({
      kind: 'REMEMBER',
      commandText: '记住这个',
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      projectCwdHint: null,
      callerIdempotencyKey: 'mcp-key-scope',
      targetHint: null,
    });
    expect(router.connectorCommandStatus(outcome.operationId, 'registration-foreign')).toBeNull();
    expect(router.connectorCommandStatus('operation-invented', registrationId)).toBeNull();
  });

  it('guides to Settings when no active model exists', async () => {
    modelAvailable = false;
    const spanId = captureText('setup-guide-marker', 'native-turn-1');
    const outcome = await router.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: '记住这个',
      projectId,
      callerIdempotencyKey: 'browser-key-setup',
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [spanId] },
    });

    expect(outcome).toMatchObject({
      outcome: 'FINAL',
      finalResult: 'MODEL_SETUP_REQUIRED',
    });
    expect(outcome.userAction?.zh).toContain('设置');
    expect(outcome.userAction?.en).toContain('Settings');
  });
});
