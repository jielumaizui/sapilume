import { createHash } from 'node:crypto';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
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
import { SqliteCognitionLexicalStore } from '../support/lexical-index/cognition-lexical-store.js';
import { CognitionLexicalIndex } from '../support/lexical-index/cognition-lexical-index.js';
import { ConnectorTurns } from '../modules/connector-turn/connector-turn.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import {
  Cognition,
  CognitionConfiguration,
} from '../modules/cognition/cognition.js';
import { CognitionSourceChangeSuspender } from '../modules/cognition/cognition-source-change-suspender.js';
import { DistillationConfiguration } from '../modules/cognition/distillation-configuration.js';
import type { TemporalValidity } from '../modules/cognition/cognition-model-port.js';

/**
 * Shared F1-06 cognition test harness (test-only; excluded from dist). The
 * model side is always the real F1-04 adapter against a local contract
 * server — never a stubbed model port. Every drive runs the MODEL claim path
 * and the MAINTENANCE lexical projection exactly like the production lanes.
 */

export interface ScriptedInterpretation {
  statement?: string;
  type?: string;
  targetSpanIds?: 'window' | string[];
  uncertainty?: 'LOW' | 'MEDIUM' | 'HIGH';
  scope?: 'TASK_LOCAL' | 'PROJECT' | 'PROJECT_AGENT' | 'USER_GLOBAL';
  allowedInfluence?: string[];
  persistence?: 'DURABLE' | 'TASK_LOCAL';
  temporalValidity?: TemporalValidity;
  /**
   * F1-07: the model's relation judgment against one request candidate
   * (revisionId must be listed in the request's candidateRevisions).
   */
  relation?: { revisionId: string; kind: 'SAME' | 'NARROWS' | 'CONTRADICTS' } | null;
}

export class ContractServer {
  readonly recorded: Array<Record<string, unknown>> = [];
  private server: Server | null = null;
  baseUrl = '';
  interpretations: ScriptedInterpretation[] = [{}];
  respond: ((body: Record<string, unknown>) => { status: number; body: unknown }) | null = null;
  /** Artificial response delay for timeout tests. */
  delayMs = 0;

  async start(): Promise<void> {
    this.server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        this.recorded.push(body);
        const finish = (): void => {
          const scripted = this.respond?.(body) ?? { status: 200, body: this.validBatch(body) };
          response.writeHead(scripted.status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(scripted.body));
        };
        if (this.delayMs > 0) {
          setTimeout(finish, this.delayMs);
        } else {
          finish();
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

  /** The spans one request carried: [spanId, byteLength] pairs. */
  requestSpans(body: Record<string, unknown>): Array<{ spanId: string; bytes: number }> {
    const messages = body['messages'] as Array<{ role: string; content: string }>;
    const userPayload = JSON.parse(
      messages.find((message) => message.role === 'user')?.content ?? '{}',
    ) as { spans: Array<{ spanId: string; text: string }> };
    return userPayload.spans.map((span) => ({
      spanId: span.spanId,
      bytes: Buffer.byteLength(span.text, 'utf8'),
    }));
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

export interface CognitionTestStack {
  readonly db: SqliteDatabase;
  readonly server: ContractServer;
  readonly userControl: UserControl;
  readonly dataLifecycle: DataLifecycle;
  readonly sourceEvidence: SourceEvidence;
  readonly turns: ConnectorTurns;
  readonly cognition: Cognition;
  readonly cognitionConfiguration: CognitionConfiguration;
  readonly lexicalIndex: CognitionLexicalIndex;
  readonly distillation: DistillationConfiguration;
  readonly userId: string;
  readonly projectId: string;
  readonly registrationId: string;
  readonly terminalFailures: Array<{ operationId: string; errorCode: string; attempts: number }>;
  modelAvailable: boolean;
  modelTimeoutMs: number;
}

export async function buildCognitionTestStack(dbPath: string): Promise<CognitionTestStack> {
  const db = openDatabase(dbPath, 5000);
  runMigrations(db, defaultMigrationsDir);
  const server = new ContractServer();
  await server.start();
  const userControl = new UserControl(new SqliteUserControlRepository(db));
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
  const sourceEvidence = new SourceEvidence(
    new SqliteSourceEvidenceRepository(db),
    dataLifecycle,
    new SqliteConfigurationRepository(db),
  );
  const turns = new ConnectorTurns(new SqliteConnectorTurnRepository(db));
  const userId = userControl.getState().userId;
  const registrationId = userControl.registerAgent('codex', 'enabled').agentRegistrationId;
  const projectId = userControl.createProject('Alpha').projectId;
  const terminalFailures: CognitionTestStack['terminalFailures'] = [];
  const holder = {
    modelAvailable: true,
    modelTimeoutMs: 5_000,
  } as Pick<CognitionTestStack, 'modelAvailable' | 'modelTimeoutMs'> & object;
  const distillation = new DistillationConfiguration({
    configurationStore: new SqliteConfigurationRepository(db),
    activeModelBudgets: () =>
      holder.modelAvailable ? { inputBudgetTokens: 8192, outputBudgetTokens: 4096 } : null,
  });
  const lexicalStore = new SqliteCognitionLexicalStore(db);
  let cognition: Cognition;
  const lexicalIndex = new CognitionLexicalIndex({
    store: lexicalStore,
    projectionSource: () => cognition,
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 30_000,
  });
  const cognitionConfiguration = new CognitionConfiguration(new SqliteConfigurationRepository(db));
  cognition = new Cognition({
    repository: new SqliteCognitionRepository(db),
    sourceEvidence,
    dataLifecycle,
    scopeAuthorization: userControl,
    modelResolver: () =>
      Promise.resolve(
        holder.modelAvailable
          ? {
              adapter: new OpenAiCompatibleCognitionModelAdapter({
                endpointUrl: `${server.baseUrl}/v1/chat/completions`,
                modelId: 'qwen3-synthetic',
                credentialSecret: null,
                inputBudgetTokens: 8192,
                outputBudgetTokens: 4096,
              }),
              profileId: 'profile-1',
              profileGeneration: 1,
              processingLocation: 'LOCAL' as const,
            }
          : null,
      ),
    configuration: cognitionConfiguration,
    distillation,
    relationCandidates: lexicalIndex,
    lexicalReceipts: lexicalStore,
    userId: () => userId,
    modelTimeoutMs: () => holder.modelTimeoutMs,
    evidenceWaitMaxMs: () => 30_000,
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 30_000,
    onTerminalFailure: (failure) => {
      terminalFailures.push(failure);
    },
  });
  const stack: CognitionTestStack = {
    db,
    server,
    userControl,
    dataLifecycle,
    sourceEvidence,
    turns,
    cognition,
    cognitionConfiguration,
    lexicalIndex,
    distillation,
    userId,
    projectId,
    registrationId,
    terminalFailures,
    get modelAvailable() {
      return holder.modelAvailable;
    },
    set modelAvailable(value: boolean) {
      holder.modelAvailable = value;
    },
    get modelTimeoutMs() {
      return holder.modelTimeoutMs;
    },
    set modelTimeoutMs(value: number) {
      holder.modelTimeoutMs = value;
    },
  };
  dataLifecycle.attachLifecycle({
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
  dataLifecycle.grantScopedUse({
    useKind: 'COGNITION_MODEL_PROCESSING',
    userId,
    projectId,
    processingLocation: 'LOCAL',
    providerId: 'profile-1',
    profileGeneration: 1,
  });
  return stack;
}

export interface CapturedTurn {
  readonly sourceId: string;
  readonly promptRevisionId: string;
  readonly promptSpanId: string;
  readonly stopRevisionId: string | null;
  readonly stopSpanId: string | null;
}

let acceptanceCounter = 0;

/** One conversation turn (prompt + optional Stop) in the given stream. */
export function captureTurn(
  stack: CognitionTestStack,
  input: {
    prompt: string;
    stop: string | null;
    nativeTurnId: string;
    nativeSessionId?: string;
    projectId?: string;
  },
): CapturedTurn {
  const nativeSessionId = input.nativeSessionId ?? 'session-1';
  const projectId = input.projectId ?? stack.projectId;
  const turn = stack.turns.begin({
    agentRegistrationId: stack.registrationId,
    connectorInstallationId: 'installation-1',
    nativeSessionId,
    nativeTurnId: input.nativeTurnId,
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
  ) => {
    acceptanceCounter += 1;
    return stack.sourceEvidence.captureConversation({
      turnId: turn.turnId,
      agentRegistrationId: stack.registrationId,
      connectorInstallationId: 'installation-1',
      nativeSessionId,
      nativeTurnId: input.nativeTurnId,
      projectId,
      eventIdentityKey: `event-${input.nativeTurnId}-${kind}`,
      acceptanceSeq: acceptanceCounter,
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
  };
  const promptCommit = capture('USER_PROMPT_SUBMITTED', input.prompt);
  const stopCommit = input.stop === null ? null : capture('ASSISTANT_STOP_OBSERVED', input.stop);
  const sourceId = stack.db.get<{ source_id: string }>(
    'SELECT source_id FROM se_source_revisions WHERE source_revision_id = ?',
    promptCommit.sourceRevisionId,
  )?.source_id;
  if (sourceId === undefined) {
    throw new Error('the captured revision has no source row');
  }
  return {
    sourceId,
    promptRevisionId: promptCommit.sourceRevisionId,
    promptSpanId: promptCommit.evidenceSpanId,
    stopRevisionId: stopCommit?.sourceRevisionId ?? null,
    stopSpanId: stopCommit?.evidenceSpanId ?? null,
  };
}

/** The wake the gateway issues inside the capture transaction (F1-06). */
export function wakeStream(
  stack: CognitionTestStack,
  nativeSessionId = 'session-1',
  projectId?: string,
): void {
  stack.cognition.noteStreamEventCommitted({
    agentRegistrationId: stack.registrationId,
    connectorInstallationId: 'installation-1',
    nativeSessionId,
    projectId: projectId ?? stack.projectId,
  });
}

/** One MODEL + MAINTENANCE pass, exactly the production lane sequence. */
export async function driveOnce(stack: CognitionTestStack): Promise<number> {
  const claims = stack.cognition.claimDue(Date.now() + 5, 4);
  for (const claim of claims) {
    await stack.cognition.executeClaim(claim, new AbortController().signal);
  }
  const lexicalClaims = stack.lexicalIndex.claimDue(Date.now() + 5, 8);
  for (const claim of lexicalClaims) {
    await stack.lexicalIndex.executeClaim(claim, new AbortController().signal);
  }
  return claims.length + lexicalClaims.length;
}

/** Drives both lanes until no claim remains (bounded). */
export async function driveAll(stack: CognitionTestStack, maxPasses = 400): Promise<void> {
  for (let pass = 0; pass < maxPasses; pass += 1) {
    if ((await driveOnce(stack)) === 0) {
      return;
    }
  }
  throw new Error('cognition drive did not quiesce within the bounded passes');
}
