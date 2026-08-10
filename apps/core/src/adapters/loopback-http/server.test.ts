import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest, createServer as createHttpServer } from 'node:http';
import { createConnection } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../sqlite/database.js';
import { SqliteDataLifecycleRepository } from '../sqlite/data-lifecycle-repository.js';
import { SqliteUserControlRepository } from '../sqlite/user-control-repository.js';
import { SqliteWebSessionRepository } from '../sqlite/web-session-repository.js';
import { runMigrations } from '../sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import {
  BackupOperationInProgress,
  RestoreMayReintroduceOldData,
} from '../../composition/backup-restore.js';
import { WebSessionBootstrap } from '../../composition/web-session-bootstrap.js';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  CONNECTOR_CONTRACT_VERSION,
} from '@sapilume/contracts/connector-contract';
import {
  LocalAgentGateway,
  type CodexPluginStatus,
  type CodexProbeResult,
} from '../../gateway/local-agent-gateway/local-agent-gateway.js';
import { SqliteAgentRuntimeRepository } from '../sqlite/agent-runtime-repository.js';
import { SqliteCognitionRepository } from '../sqlite/cognition-repository.js';
import { SqliteConfigurationRepository } from '../sqlite/configuration-repository.js';
import { SqliteContextRepository } from '../sqlite/context-repository.js';
import { SqliteModelProfileRepository } from '../sqlite/model-profile-repository.js';
import { ConfigurationCatalog } from '../../application/configuration-catalog.js';
import {
  Cognition,
  CognitionConfiguration,
} from '../../modules/cognition/cognition.js';
import { CognitionSourceChangeSuspender } from '../../modules/cognition/cognition-source-change-suspender.js';
import { ContextConfiguration } from '../../modules/context/context-configuration.js';
import { Context } from '../../modules/context/context.js';
import type { ContextPort } from '../../modules/context/context-contract.js';
import type { CognitionLexicalProjectionPort } from '../../modules/cognition/cognition-contract.js';
import { DistillationConfiguration } from '../../modules/cognition/distillation-configuration.js';
import { SqliteCognitionLexicalStore } from '../../support/lexical-index/cognition-lexical-store.js';
import { CognitionLexicalIndex } from '../../support/lexical-index/cognition-lexical-index.js';
import { ApplicationCommandRouter } from '../../application/application-command-router.js';
import { ModelProfileService } from '../../application/model-profiles.js';
import { CognitionModelConfiguration } from '../../modules/cognition/cognition-model-port.js';
import { OpenAiCompatibleCognitionModelAdapter } from '../cognition-model/openai-compatible-adapter.js';
import { ActivityLog } from '../../support/activity-log.js';
import {
  DiagnosticsCheckFailed,
  DiagnosticsReadModel,
} from '../../support/diagnostics-read-model.js';
import { NeedsAttention } from '../../support/needs-attention.js';
import { SqliteAgentSessionRepository } from '../sqlite/agent-session-repository.js';
import { SqliteConnectorInboxRepository } from '../sqlite/connector-inbox-repository.js';
import { SqliteConnectorTurnRepository } from '../sqlite/connector-turn-repository.js';
import { SqliteSourceEvidenceRepository } from '../sqlite/source-evidence-repository.js';
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { SourceIngestion } from '../../application/source-ingestion.js';
import { SourceDeletionCommandCoordinator } from '../../application/source-deletion-command.js';
import { ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';
import { InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import { RequestQuiescenceGate } from '../../support/request-quiescence.js';
import { SourceLibraryReadModel } from '../../support/read-models/source-library-read-model.js';
import { CognitionWorkshopReadModel } from '../../support/read-models/cognition-workshop-read-model.js';
import { CognitionHiveReadModel } from '../../support/read-models/cognition-hive-read-model.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { ReadModelMaintenance } from '../../support/read-models/read-model-maintenance.js';
import {
  buildControlCenterServer,
  NonLoopbackBindRejected,
  type ControlCenterServerOptions,
} from './server.js';


const TEST_BOOTSTRAP_CREDENTIAL = 'test-installation-bootstrap-credential';
const TEST_CONNECTOR_CREDENTIAL = 'test-connector-bootstrap-credential';
const TEST_LLM_CREDENTIAL_SERVICE = 'com.sapilume.test.llm-profile';
const CONTRACT_VERSION_HEADER = String(CONNECTOR_CONTRACT_VERSION);
const TEST_CANONICAL_HOSTNAME = 'sapilume-test.localhost';
const EXPECTED_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "worker-src 'none'",
  "manifest-src 'self'",
  "form-action 'self'",
].join('; ');

const CODEX_NOT_DETECTED: CodexProbeResult = {
  cli: { version: null, error: null },
  desktop: { version: null, error: null },
  ideExtensionDetected: false,
  ideExtensionError: null,
  codexInstallationId: null,
  codexInstallationIdError: null,
};

const PLUGIN_NOT_INSTALLED: CodexPluginStatus = {
  marketplaceRegistered: false,
  marketplaceSource: null,
  pluginRegistered: false,
  cachePresent: false,
  pluginInstalled: false,
  pluginEnabled: false,
  installedVersion: null,
  mcpServerConfigured: false,
  definitionDigest: null,
  error: null,
};

function canonicalHost(port: number): string {
  return `${TEST_CANONICAL_HOSTNAME}:${port}`;
}

function canonicalOrigin(port: number): string {
  return `http://${canonicalHost(port)}`;
}

function expectBrowserIsolationHeaders(
  headers: Record<string, string | string[] | number | undefined>,
): void {
  expect(headers['content-security-policy']).toBe(EXPECTED_CONTENT_SECURITY_POLICY);
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['x-frame-options']).toBe('DENY');
}

function buildTestUi(root: string): string {
  const uiDir = join(root, 'ui');
  mkdirSync(join(uiDir, 'assets'), { recursive: true });
  writeFileSync(
    join(uiDir, 'index.html'),
    '<!doctype html><html><body><div id="test-ui-entry">Sapilume UI</div></body></html>',
  );
  writeFileSync(join(uiDir, 'assets', 'app.js'), 'globalThis.sapilumeUiLoaded = true;');
  writeFileSync(join(uiDir, 'api'), 'reserved API namespace must win');
  writeFileSync(join(uiDir, 'health'), 'reserved health namespace must win');
  writeFileSync(join(uiDir, 'internal'), 'reserved internal namespace must win');
  const outsideFile = join(root, 'outside-ui.txt');
  writeFileSync(outsideFile, 'must not be served through a UI symlink');
  symlinkSync(outsideFile, join(uiDir, 'assets', 'outside-ui.txt'));
  return uiDir;
}

let lastCredentialsStore: InMemorySecureCredentialStore | null = null;

/** The endpoint the cognition route's model resolver answers with (null = no model). */
let cognitionModelEndpoint: string | null = null;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function makeServerOptions(
  db: SqliteDatabase,
  detection: CodexProbeResult = CODEX_NOT_DETECTED,
  pluginStatus: CodexPluginStatus = PLUGIN_NOT_INSTALLED,
  contextMode: 'deterministic' | 'production' = 'deterministic',
): Promise<Omit<ControlCenterServerOptions, 'port'> & {
  testing: {
    readonly context: ContextPort;
    readonly lexicalIndex: CognitionLexicalIndex;
  };
}> {
  runMigrations(db, defaultMigrationsDir);
  cognitionModelEndpoint = null;
  const userControl = new UserControl(
    new SqliteUserControlRepository(db),
    new SqliteModelProfileRepository(db),
  );
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
  const sourceEvidence = new SourceEvidence(
    new SqliteSourceEvidenceRepository(db),
    dataLifecycle,
    new SqliteConfigurationRepository(db),
  );
  const credentialsStore = new InMemorySecureCredentialStore();
  const sharedDistillation = new DistillationConfiguration({
    configurationStore: new SqliteConfigurationRepository(db),
    activeModelBudgets: () =>
      cognitionModelEndpoint === null ? null : { inputBudgetTokens: 4096, outputBudgetTokens: 1024 },
  });
  const sharedLexicalStore = new SqliteCognitionLexicalStore(db);
  const sharedLexicalIndex: CognitionLexicalIndex = new CognitionLexicalIndex({
    store: sharedLexicalStore,
    projectionSource: (): CognitionLexicalProjectionPort => sharedCognition,
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 30_000,
  });
  const sharedCognition: Cognition = new Cognition({
    repository: new SqliteCognitionRepository(db),
    sourceEvidence,
    dataLifecycle,
    scopeAuthorization: userControl,
    modelResolver: () =>
      Promise.resolve(
        cognitionModelEndpoint === null
          ? null
          : {
              adapter: new OpenAiCompatibleCognitionModelAdapter({
                endpointUrl: cognitionModelEndpoint as string,
                modelId: 'qwen3-synthetic',
                credentialSecret: null,
                inputBudgetTokens: 4096,
                outputBudgetTokens: 1024,
              }),
              profileId: 'profile-route-1',
              profileGeneration: 1,
              processingLocation: 'LOCAL' as const,
            },
      ),
    configuration: new CognitionConfiguration(new SqliteConfigurationRepository(db)),
    distillation: sharedDistillation,
    relationCandidates: sharedLexicalIndex,
    lexicalReceipts: sharedLexicalStore,
    userId: () => userControl.getState().userId,
    modelTimeoutMs: () => 5_000,
    evidenceWaitMaxMs: () => 30_000,
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 30_000,
  });
  const context: ContextPort = contextMode === 'production'
    ? new Context({
        repository: new SqliteContextRepository(db),
        lexicalCandidates: sharedLexicalIndex,
        cognition: sharedCognition,
        outputBudgetChars: () => 2_200,
        maxItems: () => 20,
        retentionDays: () => 30,
        nowMs: () => Date.now(),
        deadlineNowMs: () => performance.now(),
      })
    : new DeterministicContextPort();
  const agentRuntime = new AgentRuntime(
    new SqliteAgentRuntimeRepository(db),
    context,
    1500,
  );
  const agentGateway = new LocalAgentGateway({
    userControl,
    probes: {
      codex: {
        installation: { probeCodex: () => Promise.resolve(detection) },
        plugin: { probeCodexPlugin: () => Promise.resolve(pluginStatus) },
      },
    },
    sessions: new SqliteAgentSessionRepository(db),
    credentials: (() => {
      lastCredentialsStore = credentialsStore;
      return lastCredentialsStore;
    })(),
    bindingCredentialAccount: () => 'binding-test-codex',
    inbox: new SqliteConnectorInboxRepository(db),
    turns: new ConnectorTurns(new SqliteConnectorTurnRepository(db)),
    sourceEvidence,
    sourceIngestion: new SourceIngestion(sourceEvidence),
    dataLifecycle,
    limits: { inboxMaxPendingEvents: 1000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
    claimLeaseMs: 30_000,
    agentRuntime,
    database: db,
  });
  const readModelStore = new ReadModelStore(db);
  const sourceLibraryReadModel = new SourceLibraryReadModel(db, readModelStore);
  const cognitionWorkshopReadModel = new CognitionWorkshopReadModel(db, readModelStore);
  const cognitionHiveReadModel = new CognitionHiveReadModel(db, readModelStore);
  const readModelMaintenance = new ReadModelMaintenance({
    store: readModelStore,
    sources: sourceLibraryReadModel,
    workshop: cognitionWorkshopReadModel,
    hive: cognitionHiveReadModel,
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 30_000,
  });
  // Keep the HTTP fixture on the same delete propagation path as CoreStack:
  // index/read projections detach before Cognition re-evaluates, and the
  // Source owner erases physical rows last.
  dataLifecycle.attachLifecycle({
    participants: [
      sharedLexicalIndex,
      sourceLibraryReadModel,
      cognitionWorkshopReadModel,
      cognitionHiveReadModel,
      new CognitionSourceChangeSuspender(sharedCognition),
      sharedCognition,
      sourceEvidence,
    ],
    sourceResolution: sourceEvidence,
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 30_000,
  });
  await agentGateway.syncCatalog({ initialDeploymentSync: true });
  const needsAttention = new NeedsAttention(db);
  const activityLog = new ActivityLog(db);
  return {
    host: '127.0.0.1',
    runtimeId: 'runtime-test-1',
    sessions: new SqliteWebSessionRepository(db, 60_000),
    userControl,
    dataLifecycle,
    agentRuntime,
    agentGateway,
    uiDir: join(mkdtempSync(join(tmpdir(), 'sapilume-ui-')), 'missing-ui'),
    canonicalHostname: TEST_CANONICAL_HOSTNAME,
    sessionBootstrap: new WebSessionBootstrap(TEST_BOOTSTRAP_CREDENTIAL, 30_000),
    connectorBootstrapCredential: TEST_CONNECTOR_CREDENTIAL,
    needsAttention,
    activityLog,
    diagnosticsReadModel: new DiagnosticsReadModel(db, new ActivityLog(db), readModelStore),
    backupRestore: {
      create: () => Promise.reject(new Error('backupRestore not wired in this test')),
      restore: () => Promise.reject(new Error('backupRestore not wired in this test')),
    },
    sourceIngestion: (() => {
      const ingestion = new SourceIngestion(sourceEvidence, {
        dataLifecycle,
        transact: <T>(operation: () => T): T => db.transaction(operation),
        enqueueDistillation: (input) => sharedCognition.enqueueFileDistillation(input),
      });
      return ingestion;
    })(),
    sourceDeletionCommands: new SourceDeletionCommandCoordinator({
      dataLifecycle,
      activitySupport: {
        transact: <T>(operation: () => T): T => db.transaction(operation),
        activityLog,
        needsAttention,
      },
    }),
    sourceEvidence,
    cognition: sharedCognition,
    context,
    sourceLibraryReadModel,
    cognitionWorkshopReadModel,
    cognitionHiveReadModel,
    readModelStore,
    readModelMaintenance,
    configurationCatalog: new ConfigurationCatalog(
      sourceEvidence,
      new CognitionModelConfiguration(new SqliteConfigurationRepository(db)),
      new CognitionConfiguration(new SqliteConfigurationRepository(db)),
      sharedDistillation,
      new ContextConfiguration(new SqliteConfigurationRepository(db)),
    ),
    commandRouter: (() => {
      return new ApplicationCommandRouter({
        cognition: sharedCognition,
        userControl,
        interactiveBudgetMs: 8_000,
      });
    })(),
    modelProfiles: new ModelProfileService({
      userControl,
      dataLifecycle,
      credentials: credentialsStore,
      credentialService: TEST_LLM_CREDENTIAL_SERVICE,
      credentialAccountFor: (profileId) => `llm-test-${profileId}`,
      modelTimeoutMs: () => 30_000,
      distillationReserves: () => sharedDistillation.effectiveReserves(),
      adapterFactory: (input) => new OpenAiCompatibleCognitionModelAdapter(input),
    }),
    sessionEndWatcher: {
      register: () =>
        Promise.resolve({ contractVersion: CONNECTOR_CONTRACT_VERSION, outcome: 'WATCHING' }),
      cancel: () => Promise.resolve(),
    },
    transaction: <T>(operation: () => T): T => db.transaction(operation),
    testing: { context, lexicalIndex: sharedLexicalIndex },
  };
}

async function bootstrapSession(
  app: ReturnType<typeof buildControlCenterServer>,
  port: number,
): Promise<{ sessionToken: string; csrf: string; body: Record<string, unknown> }> {
  const ticketResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/session/open-ticket',
    headers: {
      host: `127.0.0.1:${port}`,
      'x-sapilume-bootstrap': TEST_BOOTSTRAP_CREDENTIAL,
    },
  });
  expect(ticketResponse.statusCode).toBe(200);
  const openUrl = new URL((ticketResponse.json() as { openUrl: string }).openUrl);
  const ticket = new URLSearchParams(openUrl.hash.slice(1)).get('sapilume-bootstrap');
  expect(ticket).toBeTruthy();

  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/session/bootstrap',
    headers: {
      host: canonicalHost(port),
      origin: canonicalOrigin(port),
      'content-type': 'application/json',
    },
    payload: { ticket },
  });
  expect(response.statusCode).toBe(200);
  expect(response.headers['set-cookie']).toBeUndefined();
  const body = response.json() as Record<string, unknown>;
  return {
    sessionToken: body['sessionToken'] as string,
    csrf: body['csrfToken'] as string,
    body,
  };
}

describe('loopback http adapter', () => {
  let dir: string;
  let db: SqliteDatabase;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-http-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects non-loopback bind addresses', async () => {
    const baseOptions = await makeServerOptions(db);
    expect(() => buildControlCenterServer({ ...baseOptions, host: '0.0.0.0', port: 1 })).toThrow(
      NonLoopbackBindRejected,
    );
    expect(() =>
      buildControlCenterServer({ ...baseOptions, host: '192.168.1.10', port: 1 }),
    ).toThrow(NonLoopbackBindRejected);
  });

  it('rejects unexpected Host headers (DNS rebinding guard)', async () => {
    const app = buildControlCenterServer({ ...await makeServerOptions(db), port: 23117 });
    const ok = await app.inject({ method: 'GET', url: '/health/live', headers: { host: '127.0.0.1:23117' } });
    expect(ok.json()).toEqual({ status: 'ok', runtimeId: 'runtime-test-1' });
    expect(ok.statusCode).toBe(200);
    const evil = await app.inject({ method: 'GET', url: '/health/live', headers: { host: 'evil.example.com' } });
    expect(evil.statusCode).toBe(403);
    expect(evil.json().error.code).toBe('HOST_NOT_ALLOWED');
    await app.close();
  });

  it('adds one minimal browser-isolation policy to documents, assets, APIs and errors', async () => {
    const app = buildControlCenterServer({
      ...await makeServerOptions(db),
      port: 23117,
      uiDir: buildTestUi(dir),
    });
    const responses = await Promise.all([
      app.inject({
        method: 'GET',
        url: '/',
        headers: { host: canonicalHost(23117), accept: 'text/html' },
      }),
      app.inject({
        method: 'GET',
        url: '/assets/app.js',
        headers: { host: canonicalHost(23117), accept: '*/*' },
      }),
      app.inject({
        method: 'GET',
        url: '/health/live',
        headers: { host: '127.0.0.1:23117' },
      }),
      app.inject({
        method: 'GET',
        url: '/health/live',
        headers: { host: 'evil.example.com' },
      }),
    ]);

    for (const response of responses) expectBrowserIsolationHeaders(response.headers);
    expect(EXPECTED_CONTENT_SECURITY_POLICY).not.toContain("'unsafe-eval'");
    expect(EXPECTED_CONTENT_SECURITY_POLICY).not.toContain('connect-src *');
    await app.close();
  });

  it('serves the SPA entry only for browser navigation requests', async () => {
    const app = buildControlCenterServer({
      ...await makeServerOptions(db),
      port: 23117,
      uiDir: buildTestUi(dir),
    });

    const navigation = await app.inject({
      method: 'GET',
      url: '/agents',
      headers: { host: canonicalHost(23117), accept: 'text/html,application/xhtml+xml' },
    });
    expect(navigation.statusCode).toBe(200);
    expect(navigation.headers['content-type']).toContain('text/html');
    expect(navigation.body).toContain('test-ui-entry');

    const headNavigation = await app.inject({
      method: 'HEAD',
      url: '/settings',
      headers: { host: canonicalHost(23117), accept: 'text/html' },
    });
    expect(headNavigation.statusCode).toBe(200);
    expect(headNavigation.headers['content-type']).toContain('text/html');

    for (const accept of [
      'application/json',
      'text/html;q=0, application/json',
      'text/html; q = 0, application/json',
    ]) {
      const nonNavigation = await app.inject({
        method: 'GET',
        url: '/agents',
        headers: { host: canonicalHost(23117), accept },
      });
      expect(nonNavigation.statusCode, accept).toBe(404);
      expect(nonNavigation.json().error.code, accept).toBe('NOT_FOUND');
    }

    const wrongMethod = await app.inject({
      method: 'POST',
      url: '/agents',
      headers: { host: canonicalHost(23117), accept: 'text/html' },
    });
    expect(wrongMethod.statusCode).toBe(404);
    expect(wrongMethod.json().error.code).toBe('NOT_FOUND');
    await app.close();
  });

  it('does not turn reserved or missing asset paths into an HTML success', async () => {
    const app = buildControlCenterServer({
      ...await makeServerOptions(db),
      port: 23117,
      uiDir: buildTestUi(dir),
    });

    const asset = await app.inject({
      method: 'GET',
      url: '/assets/app.js',
      headers: { host: canonicalHost(23117), accept: '*/*' },
    });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['content-type']).toContain('text/javascript');
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(asset.body).toContain('sapilumeUiLoaded');

    for (const path of [
      '/api',
      '/api/v1/missing',
      '/%61pi',
      '/%61pi/v1/missing',
      '/api%2Fv1/missing',
      '/%2561pi/v1/missing',
      '/health',
      '/health/missing',
      '/%68ealth/missing',
      '/internal',
      '/internal/missing',
      '/%69nternal/missing',
      '/assets',
      '/assets/missing.js',
      '/assets/outside-ui.txt',
      '/%61ssets/missing',
      '/%2e%2e/package.json',
    ]) {
      const response = await app.inject({
        method: 'GET',
        url: path,
        headers: { host: canonicalHost(23117), accept: 'text/html' },
      });
      expect(response.statusCode, path).toBe(404);
      expect(response.headers['content-type'], path).toContain('application/json');
      expect(response.json().error.code, path).toBe('NOT_FOUND');
    }
    await app.close();
  });

  it('does not let an anonymous local client claim a web session', async () => {
    const app = buildControlCenterServer({ ...await makeServerOptions(db), port: 23117 });
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: canonicalHost(23117) },
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.json().error.code).toBe('WEB_SESSION_BOOTSTRAP_REQUIRED');
    await app.close();
  });

  it('issues an explicit web session token and no Cookie', async () => {
    const app = buildControlCenterServer({ ...await makeServerOptions(db), port: 23117 });
    const bootstrapped = await bootstrapSession(app, 23117);
    expect(bootstrapped.sessionToken).toMatch(/^[^.]+\.[^.]+$/);
    expect(bootstrapped.body['sessionToken']).toBe(bootstrapped.sessionToken);
    expect(bootstrapped.body['sessionToken']).not.toContain('sapilume_session=');
    expect(bootstrapped.csrf).toBeTruthy();
    expect((bootstrapped.body['userControl'] as { onboardingStep: string }).onboardingStep).toBe(
      'bookmark',
    );
    expect(bootstrapped.body['userControl']).not.toHaveProperty('onboardingCompleted');
    expect(bootstrapped.body['controlCenterAddress']).toBe(`${canonicalOrigin(23117)}/`);
    const cookieOnly = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: {
        host: canonicalHost(23117),
        cookie: `sapilume_session=${bootstrapped.sessionToken}`,
      },
    });
    expect(cookieOnly.statusCode).toBe(401);
    expect(cookieOnly.json().error.code).toBe('WEB_SESSION_BOOTSTRAP_REQUIRED');
    await app.close();
  });

  it('requires the installation credential and consumes each open ticket once', async () => {
    const app = buildControlCenterServer({ ...await makeServerOptions(db), port: 23117 });
    const invalidCredential = await app.inject({
      method: 'POST',
      url: '/api/v1/session/open-ticket',
      headers: {
        host: '127.0.0.1:23117',
        'x-sapilume-bootstrap': 'wrong',
      },
    });
    expect(invalidCredential.statusCode).toBe(401);

    const issued = await app.inject({
      method: 'POST',
      url: '/api/v1/session/open-ticket',
      headers: {
        host: '127.0.0.1:23117',
        'x-sapilume-bootstrap': TEST_BOOTSTRAP_CREDENTIAL,
      },
    });
    const openUrl = new URL((issued.json() as { openUrl: string }).openUrl);
    const ticket = new URLSearchParams(openUrl.hash.slice(1)).get('sapilume-bootstrap');
    const bootstrapRequest = {
      method: 'POST' as const,
      url: '/api/v1/session/bootstrap',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'content-type': 'application/json',
      },
      payload: { ticket },
    };
    expect((await app.inject(bootstrapRequest)).statusCode).toBe(200);
    const replay = await app.inject(bootstrapRequest);
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.code).toBe('WEB_BOOTSTRAP_TICKET_INVALID');
    await app.close();
  });

  it('keeps one CSRF token valid across simultaneous page loads', async () => {
    const app = buildControlCenterServer({ ...await makeServerOptions(db), port: 23117 });
    const host = { host: canonicalHost(23117) };
    const origin = canonicalOrigin(23117);
    const bootstrapped = await bootstrapSession(app, 23117);
    const sessionToken = bootstrapped.sessionToken;

    const first = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { ...host, 'x-sapilume-web-session': sessionToken },
    });
    const second = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { ...host, 'x-sapilume-web-session': sessionToken },
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(first.headers['set-cookie']).toBeUndefined();
    expect(second.headers['set-cookie']).toBeUndefined();
    expect(first.json().sessionId).toBe(second.json().sessionId);
    expect(first.json().csrfToken).toBe(second.json().csrfToken);

    const firstTabWrite = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: {
        ...host,
        origin,
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': first.json().csrfToken,
      },
      payload: { locale: 'en' },
    });
    expect(firstTabWrite.statusCode).toBe(200);
    const secondTabWrite = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: {
        ...host,
        origin,
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': second.json().csrfToken,
      },
      payload: { locale: 'zh' },
    });
    expect(secondTabWrite.statusCode).toBe(200);
    await app.close();
  });

  it('enforces session and CSRF on writes', async () => {
    const app = buildControlCenterServer({ ...await makeServerOptions(db), port: 23117 });
    const host = { host: canonicalHost(23117) };
    const origin = canonicalOrigin(23117);

    const noCookie = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: { ...host, origin, 'content-type': 'application/json' },
      payload: { locale: 'en' },
    });
    expect(noCookie.statusCode).toBe(401);
    expect(noCookie.json().error.code).toBe('WEB_SESSION_INVALID');

    const { sessionToken, csrf } = await bootstrapSession(app, 23117);

    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: { ...host, origin, 'x-sapilume-web-session': sessionToken, 'content-type': 'application/json' },
      payload: { locale: 'en' },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json().error.code).toBe('CSRF_TOKEN_MISMATCH');

    const wrongCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: {
        ...host,
        origin,
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': 'wrong',
      },
      payload: { locale: 'en' },
    });
    expect(wrongCsrf.statusCode).toBe(403);

    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: {
        ...host,
        origin,
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: { locale: 'en' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().userControl.locale).toBe('en');
    await app.close();
  });

  it('rejects writes from foreign Origins', async () => {
    const app = buildControlCenterServer({ ...await makeServerOptions(db), port: 23117 });
    const host = { host: canonicalHost(23117) };
    const { sessionToken, csrf } = await bootstrapSession(app, 23117);

    const missingOrigin = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: {
        ...host,
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: { locale: 'en' },
    });
    expect(missingOrigin.statusCode).toBe(403);
    expect(missingOrigin.json().error.code).toBe('ORIGIN_NOT_ALLOWED');

    const evilOrigin = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: {
        ...host,
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
        origin: 'http://evil.example.com',
      },
      payload: { locale: 'en' },
    });
    expect(evilOrigin.statusCode).toBe(403);
    expect(evilOrigin.json().error.code).toBe('ORIGIN_NOT_ALLOWED');

    const goodOrigin = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: {
        ...host,
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
        origin: canonicalOrigin(23117),
      },
      payload: { locale: 'en' },
    });
    expect(goodOrigin.statusCode).toBe(200);
    await app.close();
  });

  it('rejects invalid locale values', async () => {
    const app = buildControlCenterServer({ ...await makeServerOptions(db), port: 23117 });
    const host = { host: canonicalHost(23117) };
    const { sessionToken, csrf } = await bootstrapSession(app, 23117);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/locale',
      headers: {
        ...host,
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: { locale: 'fr' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('LOCALE_INVALID');
    await app.close();
  });

  it('completes onboarding with one canonical step and the confirmed locale', async () => {
    const app = buildControlCenterServer({ ...await makeServerOptions(db), port: 23117 });
    const host = { host: canonicalHost(23117) };
    const { sessionToken, csrf } = await bootstrapSession(app, 23117);
    const headers = {
      ...host,
      origin: canonicalOrigin(23117),
      'x-sapilume-web-session': sessionToken,
      'content-type': 'application/json',
      'x-sapilume-csrf': csrf,
    };
    const acknowledged = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/onboarding/bookmark',
      headers,
      payload: {},
    });
    expect(acknowledged.statusCode).toBe(200);
    expect(acknowledged.json().userControl.onboardingStep).toBe('language');

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/onboarding/complete',
      headers,
      payload: { locale: 'en' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().userControl.locale).toBe('en');
    expect(response.json().userControl.onboardingStep).toBe('done');
    expect(response.json().userControl).not.toHaveProperty('onboardingCompleted');
    await app.close();
  });

  it('persists the canonical onboarding step so the flow is resumable', async () => {
    const app = buildControlCenterServer({ ...await makeServerOptions(db), port: 23117 });
    const host = { host: canonicalHost(23117) };
    const origin = canonicalOrigin(23117);
    const { sessionToken, csrf, body } = await bootstrapSession(app, 23117);
    expect((body['userControl'] as { onboardingStep: string }).onboardingStep).toBe('bookmark');

    const saved = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/onboarding/bookmark',
      headers: {
        ...host,
        origin,
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: {},
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().userControl.onboardingStep).toBe('language');

    const resumed = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { ...host, 'x-sapilume-web-session': sessionToken },
    });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().userControl.onboardingStep).toBe('language');
    await app.close();
  });

  it('serves projects and default-deny data uses in the session payload', async () => {
    const app = buildControlCenterServer({ ...await makeServerOptions(db), port: 23117 });
    const { body } = await bootstrapSession(app, 23117);

    expect(body['projects']).toEqual([]);
    expect(body['dataUses']).toEqual([
      { useKind: 'NEW_CONVERSATION_CAPTURE', generation: 1, grants: [] },
      { useKind: 'CONTEXT_DELIVERY', generation: 1, grants: [] },
      { useKind: 'MANUAL_FILE_IMPORT', generation: 1, grants: [] },
      { useKind: 'COGNITION_MODEL_PROCESSING', generation: 1, grants: [] },
    ]);
    expect(body['userControl']).toMatchObject({ defaultProjectId: null });
    await app.close();
  });

  it('creates, renames and selects projects through guarded write routes', async () => {
    const app = buildControlCenterServer({ ...await makeServerOptions(db), port: 23117 });
    const host = { host: canonicalHost(23117) };
    const origin = canonicalOrigin(23117);
    const { sessionToken, csrf } = await bootstrapSession(app, 23117);
    const headers = {
      ...host,
      origin,
      'x-sapilume-web-session': sessionToken,
      'content-type': 'application/json',
      'x-sapilume-csrf': csrf,
    };

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/projects',
      headers,
      payload: { name: '  Alpha  ' },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().projects).toEqual([
      { projectId: expect.any(String), name: 'Alpha' },
    ]);
    expect(created.json().userControl.defaultProjectId).toBeNull();
    const projectId = created.json().projects[0].projectId as string;

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/projects',
      headers,
      payload: { name: 'ALPHA' },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('PROJECT_NAME_CONFLICT');

    const blank = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/projects',
      headers,
      payload: { name: '   ' },
    });
    expect(blank.statusCode).toBe(400);
    expect(blank.json().error.code).toBe('PROJECT_NAME_INVALID');

    const malformed = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/projects',
      headers,
      payload: { name: '' },
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error.code).toBe('PROJECT_COMMAND_INVALID');

    const renamed = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/projects/rename',
      headers,
      payload: { projectId, name: 'Beta' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().projects).toEqual([{ projectId, name: 'Beta' }]);

    const renameMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/projects/rename',
      headers,
      payload: { projectId: 'missing-project', name: 'Gamma' },
    });
    expect(renameMissing.statusCode).toBe(404);
    expect(renameMissing.json().error.code).toBe('PROJECT_UNKNOWN');

    const selected = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/projects/select',
      headers,
      payload: { projectId },
    });
    expect(selected.statusCode).toBe(200);
    expect(selected.json().userControl.defaultProjectId).toBe(projectId);

    const selectMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/projects/select',
      headers,
      payload: { projectId: 'missing-project' },
    });
    expect(selectMissing.statusCode).toBe(404);
    expect(selectMissing.json().error.code).toBe('PROJECT_UNKNOWN');

    const session = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { ...host, 'x-sapilume-web-session': sessionToken },
    });
    expect(session.statusCode).toBe(200);
    expect(session.json().projects).toEqual([{ projectId, name: 'Beta' }]);
    expect(session.json().userControl.defaultProjectId).toBe(projectId);
    await app.close();
  });

  it('serves the supported agent catalog with desired and observed state separated', async () => {
    const detected: CodexProbeResult = {
      cli: { version: '0.142.0', error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: 'codex-installation-1',
      codexInstallationIdError: null,
    };
    const app = buildControlCenterServer({ ...(await makeServerOptions(db, detected)), port: 23117 });
    const { body } = await bootstrapSession(app, 23117);

    expect(body['agents']).toEqual([
      {
        agentRegistrationId: expect.any(String),
        agentType: 'codex',
        displayName: 'Codex',
        preference: 'enabled',
        defaultProjectId: null,
        projectMappings: [],
        observed: {
          state: 'CONNECTING',
          reasonCode: 'CODEX_PLUGIN_NOT_INSTALLED',
          cliVersion: '0.142.0',
          desktopVersion: null,
          ideExtensionDetected: false,
          pluginInstalled: false,
          pluginVersion: null,
          mcpServerConfigured: false,
        },
      },
    ]);
    await app.close();
  });

  it('toggles the connection preference through a guarded write route', async () => {
    const app = buildControlCenterServer({ ...(await makeServerOptions(db)), port: 23117 });
    const host = { host: canonicalHost(23117) };
    const origin = canonicalOrigin(23117);
    const { sessionToken, csrf, body } = await bootstrapSession(app, 23117);
    const headers = {
      ...host,
      origin,
      'x-sapilume-web-session': sessionToken,
      'content-type': 'application/json',
      'x-sapilume-csrf': csrf,
    };
    const agents = body['agents'] as Array<{ agentRegistrationId: string; preference: string }>;
    expect(agents[0]).toMatchObject({ agentType: 'codex', preference: 'disabled' });
    const registrationId = agents[0]?.agentRegistrationId as string;

    const enabled = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/agents/preference',
      headers,
      payload: { agentRegistrationId: registrationId, preference: 'enabled' },
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().agents[0]).toMatchObject({
      agentRegistrationId: registrationId,
      preference: 'enabled',
      observed: { state: 'WAITING_FOR_AGENT', reasonCode: 'CODEX_NOT_FOUND' },
    });

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/agents/preference',
      headers,
      payload: { agentRegistrationId: 'missing-agent', preference: 'enabled' },
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('AGENT_REGISTRATION_UNKNOWN');

    const malformed = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/agents/preference',
      headers,
      payload: { agentRegistrationId: registrationId, preference: 'sometimes' },
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error.code).toBe('AGENT_COMMAND_INVALID');

    const session = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { ...host, 'x-sapilume-web-session': sessionToken },
    });
    expect(session.json().agents[0].preference).toBe('enabled');
    await app.close();
  });

  it('rolls back preference and session changes when their Activity Log commit fails', async () => {
    const options = await makeServerOptions(db);
    const app = buildControlCenterServer({ ...options, port: 23117 });
    const { sessionToken, csrf, body } = await bootstrapSession(app, 23117);
    const registrationId = (body['agents'] as Array<{ agentRegistrationId: string }>)[0]
      ?.agentRegistrationId as string;
    db.exec(
      `CREATE TRIGGER reject_preference_activity
       BEFORE INSERT ON app_activity_log
       WHEN NEW.kind = 'AGENT_PREFERENCE_CHANGED'
       BEGIN SELECT RAISE(ABORT, 'activity log rejected'); END`,
    );

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/agents/preference',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: { agentRegistrationId: registrationId, preference: 'enabled' },
    });

    expect(response.statusCode).toBe(500);
    expect(options.userControl.getAgentConnection(registrationId)?.preference).toBe('disabled');
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM app_activity_log WHERE kind = 'AGENT_PREFERENCE_CHANGED'",
      )?.n,
    ).toBe(0);
    await app.close();
  });

  it('guards the internal connector status route with credential and contract version', async () => {
    const app = buildControlCenterServer({ ...(await makeServerOptions(db)), port: 23117 });
    const host = { host: `127.0.0.1:23117` };

    const missingCredential = await app.inject({
      method: 'GET',
      url: '/internal/v1/bootstrap/status',
      headers: host,
    });
    expect(missingCredential.statusCode).toBe(401);
    expect(missingCredential.json().error.code).toBe('CONNECTOR_BOOTSTRAP_CREDENTIAL_INVALID');

    const wrongCredential = await app.inject({
      method: 'GET',
      url: '/internal/v1/bootstrap/status',
      headers: { ...host, 'x-sapilume-connector-bootstrap': 'wrong' },
    });
    expect(wrongCredential.statusCode).toBe(401);

    const wrongVersion = await app.inject({
      method: 'GET',
      url: '/internal/v1/bootstrap/status',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': '10',
      },
    });
    expect(wrongVersion.statusCode).toBe(409);
    expect(wrongVersion.json().error.code).toBe('CONNECTOR_CONTRACT_VERSION_MISMATCH');

    const ok = await app.inject({
      method: 'GET',
      url: '/internal/v1/bootstrap/status',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      agentType: 'codex',
      registration: { preference: 'disabled' },
      observed: { state: 'WAITING_FOR_AGENT', reasonCode: 'CODEX_NOT_FOUND' },
    });
    expect(ok.body).not.toContain(TEST_CONNECTOR_CREDENTIAL);
    await app.close();
  });

  it('rejects connector status requests from browser origins without the credential', async () => {
    const app = buildControlCenterServer({ ...(await makeServerOptions(db)), port: 23117 });
    const { sessionToken } = await bootstrapSession(app, 23117);

    const fromBrowser = await app.inject({
      method: 'GET',
      url: '/internal/v1/bootstrap/status',
      headers: { host: canonicalHost(23117), 'x-sapilume-web-session': sessionToken },
    });
    expect(fromBrowser.statusCode).toBe(401);
    expect(fromBrowser.json().error.code).toBe('CONNECTOR_BOOTSTRAP_CREDENTIAL_INVALID');
    await app.close();
  });

  it('runs the bootstrap handshake only with credential, version and a content-free body', async () => {
    const detected: CodexProbeResult = {
      cli: { version: '0.142.0', error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: 'codex-installation-1',
      codexInstallationIdError: null,
    };
    const app = buildControlCenterServer({ ...(await makeServerOptions(db, detected)), port: 23117 });
    const host = { host: '127.0.0.1:23117' };
    const handshakeBody = {
      agentType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'native-session-1',
      sessionStartSource: 'startup',
    };
    const credentialHeaders = {
      'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
      'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
    };

    const noCredential = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: { ...host, 'content-type': 'application/json' },
      payload: handshakeBody,
    });
    expect(noCredential.statusCode).toBe(401);

    const withContent = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: { ...host, ...credentialHeaders, 'content-type': 'application/json' },
      payload: { ...handshakeBody, prompt: 'user content must be rejected' },
    });
    expect(withContent.statusCode).toBe(400);
    expect(withContent.json().error.code).toBe('CONNECTOR_REQUEST_INVALID');

    db.run(
      `INSERT INTO app_needs_attention
         (issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms)
       VALUES ('historical-gap', 'CONNECTOR_GAP', 'codex', 'open', 'lost event', 1, 1)`,
    );

    const ok = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: { ...host, ...credentialHeaders, 'content-type': 'application/json' },
      payload: handshakeBody,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      outcome: 'CONNECTED',
      sessionGeneration: 1,
      preference: 'enabled',
    });
    expect(ok.json().bindingKeychainAccount).toEqual(expect.any(String));
    expect(
      db.get<{ state: string }>(
        "SELECT state FROM app_needs_attention WHERE issue_id = 'historical-gap'",
      ),
    ).toEqual({ state: 'open' });

    // The exchange path authenticates with the binding secret, not the
    // bootstrap credential.
    const forged = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/handshake',
      headers: {
        ...host,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'x-sapilume-agent-binding': 'forged',
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-1',
      },
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.json().error.code).toBe('AGENT_BINDING_INVALID');
    await app.close();
  });

  it('guards host-exit watches and lets real SessionEnd cancel the fallback', async () => {
    const detected: CodexProbeResult = {
      cli: { version: '0.142.0', error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: 'codex-installation-1',
      codexInstallationIdError: null,
    };
    const options = await makeServerOptions(db, detected);
    const registered: unknown[] = [];
    const cancelled: unknown[] = [];
    let watchOutcome: 'WATCHING' | 'ENDED' = 'WATCHING';
    options.sessionEndWatcher = {
      register: (request) => {
        registered.push(request);
        return Promise.resolve({
          contractVersion: CONNECTOR_CONTRACT_VERSION,
          outcome: watchOutcome,
        });
      },
      cancel: (request) => {
        cancelled.push(request);
        return Promise.resolve();
      },
    };
    const app = buildControlCenterServer({ ...options, port: 23117 });
    const headers = {
      host: '127.0.0.1:23117',
      'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
      'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
      'content-type': 'application/json',
    };
    const identity = {
      agentType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'native-session-1',
    } as const;
    const handshake = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers,
      payload: { ...identity, sessionStartSource: 'startup' },
    });
    expect(handshake.json().outcome).toBe('CONNECTED');

    const forgedContent = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/session-end-watch',
      headers,
      payload: {
        ...identity,
        hostProcess: { pid: 300, startedAt: 'Wed Aug 6 05:20:00 2026' },
        prompt: 'must not cross the bootstrap route',
      },
    });
    expect(forgedContent.statusCode).toBe(400);

    const watch = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/session-end-watch',
      headers,
      payload: {
        ...identity,
        hostProcess: { pid: 300, startedAt: 'Wed Aug 6 05:20:00 2026' },
      },
    });
    expect(watch.statusCode).toBe(200);
    expect(watch.json()).toEqual({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome: 'WATCHING',
    });
    expect(registered).toHaveLength(1);
    expect(cancelled).toHaveLength(0);

    const ended = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/session-ended',
      headers,
      payload: { ...identity, reason: 'other' },
    });
    expect(ended.statusCode).toBe(200);
    expect(ended.json()).toMatchObject({ outcome: 'ENDED' });
    expect(cancelled).toEqual([{ ...identity, reason: 'other' }]);

    const staleWatch = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/session-end-watch',
      headers,
      payload: {
        ...identity,
        hostProcess: { pid: 300, startedAt: 'Wed Aug 6 05:20:00 2026' },
      },
    });
    expect(staleWatch.json()).toEqual({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome: 'NO_ACTIVE_SESSION',
    });
    expect(registered).toHaveLength(1);

    const nextIdentity = { ...identity, nativeSessionId: 'native-session-2' };
    const nextHandshake = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers,
      payload: { ...nextIdentity, sessionStartSource: 'startup' },
    });
    expect(nextHandshake.json().outcome).toBe('CONNECTED');
    watchOutcome = 'ENDED';
    const alreadyExited = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/session-end-watch',
      headers,
      payload: {
        ...nextIdentity,
        hostProcess: { pid: 301, startedAt: 'Wed Aug 6 05:21:00 2026' },
      },
    });
    expect(alreadyExited.json()).toEqual({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome: 'ENDED',
    });
    const registrationId = options.agentGateway.connectorStatus('codex').registration
      ?.agentRegistrationId;
    expect(registrationId).toEqual(expect.any(String));
    expect(
      new SqliteAgentSessionRepository(db).findOpen(registrationId as string)
        ?.activeNativeSessionIds,
    ).toEqual([]);
    expect(cancelled).toHaveLength(1);
    await app.close();
  });

  it('retires a watch when SessionEnd races its asynchronous process probe', async () => {
    const detected: CodexProbeResult = {
      cli: { version: '0.142.0', error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: 'codex-installation-1',
      codexInstallationIdError: null,
    };
    const options = await makeServerOptions(db, detected);
    const probeStarted = deferred();
    const releaseProbe = deferred();
    const cancelled: unknown[] = [];
    options.sessionEndWatcher = {
      register: async () => {
        probeStarted.resolve();
        await releaseProbe.promise;
        return { contractVersion: CONNECTOR_CONTRACT_VERSION, outcome: 'WATCHING' };
      },
      cancel: (request) => {
        cancelled.push(request);
        return Promise.resolve();
      },
    };
    const app = buildControlCenterServer({ ...options, port: 23117 });
    const headers = {
      host: '127.0.0.1:23117',
      'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
      'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
      'content-type': 'application/json',
    };
    const identity = {
      agentType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'native-session-race',
    } as const;
    const handshake = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers,
      payload: { ...identity, sessionStartSource: 'startup' },
    });
    expect(handshake.json().outcome).toBe('CONNECTED');

    const watchPromise = app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/session-end-watch',
      headers,
      payload: {
        ...identity,
        hostProcess: { pid: 300, startedAt: 'Wed Aug 6 05:20:00 2026' },
      },
    });
    await probeStarted.promise;
    const ended = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/session-ended',
      headers,
      payload: { ...identity, reason: 'other' },
    });
    expect(ended.json().outcome).toBe('ENDED');
    releaseProbe.resolve();

    const watch = await watchPromise;
    expect(watch.json()).toEqual({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome: 'NO_ACTIVE_SESSION',
    });
    expect(cancelled).toEqual([
      { ...identity, reason: 'other' },
      {
        ...identity,
        hostProcess: { pid: 300, startedAt: 'Wed Aug 6 05:20:00 2026' },
      },
    ]);
    await app.close();
  });

  it('rebinds through the guarded browser route after an identity conflict', async () => {
    const detected: CodexProbeResult = {
      cli: { version: '0.142.0', error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: 'codex-installation-1',
      codexInstallationIdError: null,
    };
    const app = buildControlCenterServer({ ...(await makeServerOptions(db, detected)), port: 23117 });
    const host = { host: '127.0.0.1:23117' };
    const { sessionToken, csrf, body } = await bootstrapSession(app, 23117);
    const registrationId = (body['agents'] as Array<{ agentRegistrationId: string }>)[0]
      ?.agentRegistrationId as string;

    const handshake = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-1',
        sessionStartSource: 'startup',
      },
    });
    expect(handshake.json().outcome).toBe('CONNECTED');

    const conflict = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'another-installation',
        nativeSessionId: 'native-session-2',
        sessionStartSource: 'startup',
      },
    });
    expect(conflict.json()).toMatchObject({
      outcome: 'REBIND_REQUIRED',
      reasonCode: 'BINDING_CONFLICT',
    });

    const rebind = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/agents/rebind',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: { agentRegistrationId: registrationId },
    });
    expect(rebind.statusCode).toBe(200);
    expect(rebind.json().agents[0].observed.state).not.toBe('CONNECTED');

    const fresh = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'another-installation',
        nativeSessionId: 'native-session-2',
        sessionStartSource: 'startup',
      },
    });
    expect(fresh.json()).toMatchObject({ outcome: 'CONNECTED', sessionGeneration: 2 });
    await app.close();
  });

  it('restores the Binding credential when the rebind Activity Log commit fails', async () => {
    const detected: CodexProbeResult = {
      cli: { version: '0.142.0', error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: 'codex-installation-1',
      codexInstallationIdError: null,
    };
    const options = await makeServerOptions(db, detected);
    const app = buildControlCenterServer({ ...options, port: 23117 });
    const { sessionToken, csrf, body } = await bootstrapSession(app, 23117);
    const registrationId = (body['agents'] as Array<{ agentRegistrationId: string }>)[0]
      ?.agentRegistrationId as string;
    const handshake = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: {
        host: '127.0.0.1:23117',
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-1',
        sessionStartSource: 'startup',
      },
    });
    expect(handshake.json().outcome).toBe('CONNECTED');
    const binding = options.userControl.getActiveLocalAgentBinding(registrationId);
    const credentials = lastCredentialsStore;
    if (binding === null || credentials === null) {
      throw new Error('binding credential was not established');
    }
    const secret = await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      binding.keychainAccount,
    );
    db.exec(
      `CREATE TRIGGER reject_rebind_activity
       BEFORE INSERT ON app_activity_log
       WHEN NEW.kind = 'AGENT_REBOUND'
       BEGIN SELECT RAISE(ABORT, 'activity log rejected'); END`,
    );

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/agents/rebind',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: { agentRegistrationId: registrationId },
    });

    expect(response.statusCode).toBe(500);
    expect(options.userControl.getActiveLocalAgentBinding(registrationId)?.bindingId).toBe(
      binding.bindingId,
    );
    await expect(
      credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, binding.keychainAccount),
    ).resolves.toBe(secret);
    expect(options.agentGateway.connectorStatus('codex').sessionGeneration).toBe(1);
    await app.close();
  });

  it('rejects the F1-07 v10 Connector on both v11 handshake routes', async () => {
    const app = buildControlCenterServer({ ...(await makeServerOptions(db)), port: 23117 });
    const host = { host: '127.0.0.1:23117' };

    const bootstrap = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': '10',
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'n1',
        sessionStartSource: 'startup',
      },
    });
    expect(bootstrap.statusCode).toBe(409);
    expect(bootstrap.json().error.code).toBe('CONNECTOR_CONTRACT_VERSION_MISMATCH');

    const exchange = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/handshake',
      headers: {
        ...host,
        'x-sapilume-contract-version': '10',
        'x-sapilume-agent-binding': 'anything',
        'content-type': 'application/json',
      },
      payload: { agentType: 'codex', nativeSessionId: 'n1' },
    });
    expect(exchange.statusCode).toBe(409);
    expect(exchange.json().error.code).toBe('CONNECTOR_CONTRACT_VERSION_MISMATCH');
    await app.close();
  });

  it('closing the preference switch terminates the open session', async () => {
    const detected: CodexProbeResult = {
      cli: { version: '0.142.0', error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: 'codex-installation-1',
      codexInstallationIdError: null,
    };
    const app = buildControlCenterServer({ ...(await makeServerOptions(db, detected)), port: 23117 });
    const host = { host: '127.0.0.1:23117' };
    const { sessionToken, csrf, body } = await bootstrapSession(app, 23117);
    const registrationId = (body['agents'] as Array<{ agentRegistrationId: string }>)[0]
      ?.agentRegistrationId as string;

    const handshake = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'n1',
        sessionStartSource: 'startup',
      },
    });
    expect(handshake.json().outcome).toBe('CONNECTED');

    const status = await app.inject({
      method: 'GET',
      url: '/internal/v1/bootstrap/status',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
      },
    });
    expect(status.json().sessionGeneration).toBe(1);

    const disable = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/agents/preference',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: { agentRegistrationId: registrationId, preference: 'disabled' },
    });
    expect(disable.statusCode).toBe(200);

    const after = await app.inject({
      method: 'GET',
      url: '/internal/v1/bootstrap/status',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
      },
    });
    expect(after.json().sessionGeneration).toBeNull();

    const disabledHandshake = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'n2',
        sessionStartSource: 'startup',
      },
    });
    expect(disabledHandshake.json().outcome).toBe('AGENT_DISABLED');
    await app.close();
  });

  it('runs the preflight boundary over HTTP with binding auth and version guard', async () => {
    const detected: CodexProbeResult = {
      cli: { version: '0.142.0', error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: 'codex-installation-1',
      codexInstallationIdError: null,
    };
    const app = buildControlCenterServer({ ...(await makeServerOptions(db, detected)), port: 23117 });
    const host = { host: '127.0.0.1:23117' };

    const handshake = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'n1',
        sessionStartSource: 'startup',
      },
    });
    expect(handshake.json().outcome).toBe('CONNECTED');
    const account = handshake.json().bindingKeychainAccount as string;
    const secret = await lastCredentialsStore?.read(
      'com.sapilume.agent-binding',
      account,
    );
    expect(secret).toEqual(expect.any(String));

    const preflightBody = {
      agentType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'n1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeTurnId: 'turn-1',
      projectHint: { cwd: '/Users/alice/work' },
    };
    const preflight = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/preflight',
      headers: {
        ...host,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'x-sapilume-agent-binding': secret as string,
        'content-type': 'application/json',
      },
      payload: preflightBody,
    });
    expect(preflight.statusCode).toBe(200);
    expect(preflight.json()).toMatchObject({
      outcome: 'PROJECT_UNBOUND',
      captureEligible: false,
      contextEligible: false,
    });
    expect(preflight.json().userAction).toMatchObject({ zh: expect.any(String), en: expect.any(String) });

    const wrongVersion = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/preflight',
      headers: {
        ...host,
        'x-sapilume-contract-version': '999',
        'x-sapilume-agent-binding': secret as string,
        'content-type': 'application/json',
      },
      payload: preflightBody,
    });
    expect(wrongVersion.statusCode).toBe(409);

    const forged = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/preflight',
      headers: {
        ...host,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'x-sapilume-agent-binding': 'forged',
        'content-type': 'application/json',
      },
      payload: preflightBody,
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.json().error.code).toBe('AGENT_BINDING_INVALID');

    const withContent = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/preflight',
      headers: {
        ...host,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'x-sapilume-agent-binding': secret as string,
        'content-type': 'application/json',
      },
      payload: { ...preflightBody, prompt: 'must be rejected' },
    });
    expect(withContent.statusCode).toBe(400);
    await app.close();
  });

  it('manages agent project mappings through guarded browser routes', async () => {
    const app = buildControlCenterServer({ ...(await makeServerOptions(db)), port: 23117 });
    const { sessionToken, csrf } = await bootstrapSession(app, 23117);
    const headers = {
      host: canonicalHost(23117),
      origin: canonicalOrigin(23117),
      'x-sapilume-web-session': sessionToken,
      'content-type': 'application/json',
      'x-sapilume-csrf': csrf,
    };
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/projects',
      headers,
      payload: { name: 'Alpha' },
    });
    const projectId = created.json().projects[0].projectId as string;
    const sessionBody = (
      await app.inject({
        method: 'GET',
        url: '/api/v1/session',
        headers: { host: canonicalHost(23117), 'x-sapilume-web-session': sessionToken },
      })
    ).json();
    const regId = sessionBody.agents[0].agentRegistrationId as string;

    const mapped = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/agents/project-mappings',
      headers,
      payload: {
        agentRegistrationId: regId,
        connectorInstallationId: null,
        kind: 'cwd',
        key: '/Users/alice/work',
        projectId,
      },
    });
    expect(mapped.statusCode).toBe(200);
    expect(mapped.json().agents[0].projectMappings).toEqual([
      {
        mappingId: expect.any(String),
        agentRegistrationId: regId,
        connectorInstallationId: null,
        kind: 'cwd',
        key: '/Users/alice/work',
        projectId,
      },
    ]);

    const unknownProject = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/agents/project-mappings',
      headers,
      payload: {
        agentRegistrationId: regId,
        connectorInstallationId: null,
        kind: 'cwd',
        key: '/x',
        projectId: 'missing',
      },
    });
    expect(unknownProject.statusCode).toBe(404);

    const mappingId = mapped.json().agents[0].projectMappings[0].mappingId as string;
    const removed = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/agents/project-mappings/remove',
      headers,
      payload: { mappingId },
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().agents[0].projectMappings).toEqual([]);
    await app.close();
  });

  it('accepts events over HTTP only with binding token and matching version', async () => {
    const detected: CodexProbeResult = {
      cli: { version: '0.142.0', error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: 'codex-installation-1',
      codexInstallationIdError: null,
    };
    const app = buildControlCenterServer({ ...(await makeServerOptions(db, detected)), port: 23117 });
    const host = { host: '127.0.0.1:23117' };

    const handshake = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'n1',
        sessionStartSource: 'startup',
      },
    });
    const account = handshake.json().bindingKeychainAccount as string;
    const secret = await lastCredentialsStore?.read('com.sapilume.agent-binding', account);

    const eventBody = {
      schemaVersion: 1,
      connectorType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'n1',
      nativeTurnId: 'turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      bridgeRequestId: 'bridge-request-1',
      stopHookActive: null,
      projectHint: null,
      payload: 'synthetic content',
      occurredAtMs: null,
      capturedAtMs: Date.now(),
    };

    const malformed = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/events',
      headers: {
        ...host,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'x-sapilume-agent-binding': secret as string,
        'content-type': 'application/json',
      },
      payload: { schemaVersion: 1, connectorType: 'codex' },
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error.code).toBe('CONNECTOR_REQUEST_INVALID');

    const userWithStopState = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/events',
      headers: {
        ...host,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'x-sapilume-agent-binding': secret as string,
        'content-type': 'application/json',
      },
      payload: { ...eventBody, stopHookActive: false },
    });
    expect(userWithStopState.statusCode).toBe(400);

    const stopWithoutStopState = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/events',
      headers: {
        ...host,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'x-sapilume-agent-binding': secret as string,
        'content-type': 'application/json',
      },
      payload: { ...eventBody, eventKind: 'ASSISTANT_STOP_OBSERVED', stopHookActive: null },
    });
    expect(stopWithoutStopState.statusCode).toBe(400);

    const forged = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/events',
      headers: {
        ...host,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'x-sapilume-agent-binding': 'forged',
        'content-type': 'application/json',
      },
      payload: eventBody,
    });
    expect(forged.statusCode).toBe(401);

    const wrongVersion = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/events',
      headers: {
        ...host,
        'x-sapilume-contract-version': '999',
        'x-sapilume-agent-binding': secret as string,
        'content-type': 'application/json',
      },
      payload: eventBody,
    });
    expect(wrongVersion.statusCode).toBe(409);

    // Default deny: capture revoked → typed denial, nothing persisted.
    const denied = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/events',
      headers: {
        ...host,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'x-sapilume-agent-binding': secret as string,
        'content-type': 'application/json',
      },
      payload: eventBody,
    });
    expect(denied.statusCode).toBe(200);
    expect(denied.json().outcome).toBe('PROJECT_UNBOUND');
    expect(denied.body).not.toContain('synthetic content');

    // The context route enforces version, binding and body schema.
    const contextBody = {
      agentType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'n1',
      nativeTurnId: 'turn-1',
      taskText: 'context task',
      projectHint: { cwd: '/Users/alice/work' },
    };
    const contextWrongVersion = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/context',
      headers: {
        ...host,
        'x-sapilume-contract-version': '999',
        'x-sapilume-agent-binding': secret as string,
        'content-type': 'application/json',
      },
      payload: contextBody,
    });
    expect(contextWrongVersion.statusCode).toBe(409);

    const contextForged = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/context',
      headers: {
        ...host,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'x-sapilume-agent-binding': 'forged',
        'content-type': 'application/json',
      },
      payload: contextBody,
    });
    expect(contextForged.statusCode).toBe(401);

    const contextMalformed = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/context',
      headers: {
        ...host,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'x-sapilume-agent-binding': secret as string,
        'content-type': 'application/json',
      },
      payload: { agentType: 'codex' },
    });
    expect(contextMalformed.statusCode).toBe(400);

    const contextOk = await app.inject({
      method: 'POST',
      url: '/internal/v1/exchange/context',
      headers: {
        ...host,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'x-sapilume-agent-binding': secret as string,
        'content-type': 'application/json',
      },
      payload: contextBody,
    });
    // No project bound here, so resolution blocks before eligibility.
    expect(contextOk.statusCode).toBe(200);
    expect(contextOk.json().outcome).toBe('PROJECT_UNBOUND');
    expect(contextOk.json().contextText).toBeNull();
    await app.close();
  });

  it('serves needs-attention and diagnostics, and dismisses issues', async () => {
    const app = buildControlCenterServer({ ...(await makeServerOptions(db)), port: 23117 });
    const { sessionToken, csrf, body } = await bootstrapSession(app, 23117);
    expect(body['needsAttention']).toEqual([]);
    expect(body['diagnostics']).toMatchObject({ coreVersion: expect.any(String), pendingJobs: 0 });

    // Seed one issue directly, then dismiss it through the guarded route.
    db.run(
      `INSERT INTO app_needs_attention (issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms)
       VALUES ('issue-1', 'CONNECTOR_GAP', 'codex', 'open', 'CORE_UNREACHABLE ×2', 1, 1)`,
    );
    const session = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: canonicalHost(23117), 'x-sapilume-web-session': sessionToken },
    });
    expect(session.statusCode, session.body).toBe(200);
    expect(session.json().needsAttention).toEqual([
      expect.objectContaining({ issueId: 'issue-1', code: 'CONNECTOR_GAP' }),
    ]);

    const dismissed = await app.inject({
      method: 'POST',
      url: '/api/v1/needs-attention/dismiss',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: { issueId: 'issue-1' },
    });
    expect(dismissed.statusCode).toBe(200);

    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/needs-attention/dismiss',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: { issueId: 'issue-1' },
    });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });

  it('keeps a Needs Attention issue open when its dismissal log cannot commit', async () => {
    const app = buildControlCenterServer({ ...(await makeServerOptions(db)), port: 23117 });
    const { sessionToken, csrf } = await bootstrapSession(app, 23117);
    db.run(
      `INSERT INTO app_needs_attention (issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms)
       VALUES ('issue-log-failure', 'CONNECTOR_GAP', 'codex', 'open', 'gap', 1, 1)`,
    );
    db.exec(
      `CREATE TRIGGER reject_dismiss_activity
       BEFORE INSERT ON app_activity_log
       WHEN NEW.kind = 'NEEDS_ATTENTION_DISMISSED'
       BEGIN SELECT RAISE(ABORT, 'activity log rejected'); END`,
    );

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/needs-attention/dismiss',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: { issueId: 'issue-log-failure' },
    });

    expect(response.statusCode).toBe(500);
    expect(
      db.get<{ state: string }>(
        "SELECT state FROM app_needs_attention WHERE issue_id = 'issue-log-failure'",
      ),
    ).toEqual({ state: 'open' });
    await app.close();
  });

  it('re-probes the catalog through the guarded route without touching preferences', async () => {
    const app = buildControlCenterServer({ ...(await makeServerOptions(db)), port: 23117 });
    const { sessionToken, csrf } = await bootstrapSession(app, 23117);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/reprobe',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().agents[0]).toMatchObject({
      agentType: 'codex',
      preference: 'disabled',
    });
    expect(response.json().diagnostics.recentActivity[0]).toMatchObject({
      kind: 'AGENT_REPROBED',
      summary: 'catalog re-synced',
    });
    expect(response.json().needsAttention).toEqual([]);
    await app.close();
  });

  it('does not resolve a reprobe issue when the reprobe Activity Log cannot commit', async () => {
    const app = buildControlCenterServer({ ...(await makeServerOptions(db)), port: 23117 });
    const { sessionToken, csrf } = await bootstrapSession(app, 23117);
    db.run(
      `INSERT INTO app_needs_attention (issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms)
       VALUES ('reprobe-failure', 'AGENT_REPROBE_FAILED', 'codex', 'open', 'probe failed', 1, 1)`,
    );
    db.exec(
      `CREATE TRIGGER reject_reprobe_activity
       BEFORE INSERT ON app_activity_log
       WHEN NEW.kind = 'AGENT_REPROBED'
       BEGIN SELECT RAISE(ABORT, 'activity log rejected'); END`,
    );

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/reprobe',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: {},
    });

    expect(response.statusCode).toBe(500);
    expect(
      db.get<{ state: string }>(
        "SELECT state FROM app_needs_attention WHERE issue_id = 'reprobe-failure'",
      ),
    ).toEqual({ state: 'open' });
    await app.close();
  });

  it('serves the Control Center session even when the connector probe fails', async () => {
    const broken: CodexPluginStatus = {
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      definitionDigest: null,
      error: 'config.toml unreadable',
    };
    const detected: CodexProbeResult = {
      cli: { version: '0.142.0', error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: 'codex-installation-1',
      codexInstallationIdError: null,
    };
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db, detected, broken)),
      port: 23117,
    });
    const { body } = await bootstrapSession(app, 23117);
    expect((body['agents'] as Array<{ observed: { state: string } }>)[0]?.observed.state).toBe(
      'ERROR',
    );
    expect(body['projects']).toEqual([]);
    await app.close();
  });

  it('maps the restore confirmation gate to a 409 carrying the backup preview', async () => {
    const preview = {
      createdAtMs: 1_760_000_000_000,
      maxMigrationVersion: 10,
      installationId: 'installation-1',
      inventory: {
        projects: 1,
        sources: 2,
        sourceRevisions: 5,
        pendingInboxEvents: 0,
        deletionTombstones: 1,
        dataUseGrants: 2,
      },
    };
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: 23117,
      backupRestore: {
        create: () => Promise.reject(new Error('not wired')),
        restore: () => Promise.reject(new RestoreMayReintroduceOldData(preview)),
      },
    });
    const { sessionToken, csrf } = await bootstrapSession(app, 23117);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/backup/restore',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: { path: '/tmp/whatever.sapbk' },
    });
    expect(response.statusCode).toBe(409);
    const body = response.json() as { error: { code: string; details?: { backup?: unknown } } };
    expect(body.error.code).toBe('RESTORE_MAY_REINTRODUCE_OLD_DATA');
    expect(body.error.details?.backup).toEqual(preview);
    await app.close();
  });

  it('issues a one-time restore receipt that only the restoring Web session can consume', async () => {
    const preview = {
      createdAtMs: 1_760_000_000_000,
      maxMigrationVersion: 10,
      installationId: 'installation-1',
      inventory: {
        projects: 1,
        sources: 2,
        sourceRevisions: 5,
        pendingInboxEvents: 0,
        deletionTombstones: 1,
        dataUseGrants: 2,
      },
    };
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: 23117,
      backupRestore: {
        create: () => Promise.reject(new Error('not wired')),
        restore: () => Promise.resolve({ restored: true as const, backup: preview }),
      },
    });
    const restoringSession = await bootstrapSession(app, 23117);
    const otherSession = await bootstrapSession(app, 23117);
    const restore = await app.inject({
      method: 'POST',
      url: '/api/v1/backup/restore',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': restoringSession.sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': restoringSession.csrf,
      },
      payload: { path: '/tmp/whatever.sapbk' },
    });
    expect(restore.statusCode).toBe(200);
    const receipt = (restore.json() as { receipt: string }).receipt;
    expect(receipt).toHaveLength(32);

    const consume = (session: typeof restoringSession) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/backup/restore/receipt',
        headers: {
          host: canonicalHost(23117),
          origin: canonicalOrigin(23117),
          'x-sapilume-web-session': session.sessionToken,
          'content-type': 'application/json',
          'x-sapilume-csrf': session.csrf,
        },
        payload: { receipt },
      });

    expect((await consume(otherSession)).json()).toEqual({ verified: false });
    expect((await consume(restoringSession)).json()).toEqual({ verified: true });
    expect((await consume(restoringSession)).json()).toEqual({ verified: false });
    await app.close();
  });

  it('maps a concurrent backup operation to 409', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: 23117,
      backupRestore: {
        create: () => Promise.reject(new BackupOperationInProgress()),
        restore: () => Promise.reject(new Error('not wired')),
      },
    });
    const { sessionToken, csrf } = await bootstrapSession(app, 23117);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/backup/create',
      headers: {
        host: canonicalHost(23117),
        origin: canonicalOrigin(23117),
        'x-sapilume-web-session': sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': csrf,
      },
      payload: {},
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('BACKUP_OPERATION_IN_PROGRESS');
    await app.close();
  });

  it('keeps an aborted request leased until its handler has actually finished', async () => {
    const gate = new RequestQuiescenceGate();
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: 23117,
      requestGate: gate,
    });
    const handlerStarted = deferred();
    const releaseHandler = deferred();
    const abortObserved = deferred();
    app.addHook('onRequestAbort', async (_request) => abortObserved.resolve());
    app.get('/test/slow-handler', async () => {
      handlerStarted.resolve();
      await releaseHandler.promise;
      return { ok: true };
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const address = app.server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('test server did not publish a TCP address');
      }
      const client = httpRequest({
        host: '127.0.0.1',
        port: address.port,
        path: '/test/slow-handler',
        headers: { host: canonicalHost(23117) },
      });
      client.on('error', () => undefined);
      client.end();
      await handlerStarted.promise;
      client.destroy();
      await abortObserved.promise;

      await gate.enter('restore');
      let exclusiveEntered = false;
      const exclusive = gate.runExclusive('restore', async () => {
        exclusiveEntered = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(exclusiveEntered).toBe(false);

      releaseHandler.resolve();
      await exclusive;
      expect(exclusiveEntered).toBe(true);
      gate.leave('restore');
    } finally {
      releaseHandler.resolve();
      gate.leave('restore');
      await app.close();
    }
  });
});


describe('F1-02 browser routes: file import, grants, configuration, model profile', () => {
  let dir: string;
  let db: SqliteDatabase;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-f102-server-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const TEST_PORT = 23199;

  function multipartPayload(
    fields: Record<string, string>,
    file: { name: string; type: string; data: Buffer } | null,
  ): { payload: Buffer; contentType: string } {
    const boundary = '----sapilume-test-boundary-7f3a';
    const parts: Buffer[] = [];
    for (const [name, value] of Object.entries(fields)) {
      parts.push(
        Buffer.from(
          `--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
          'utf8',
        ),
      );
    }
    if (file !== null) {
      parts.push(
        Buffer.from(
          `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${file.name}"\r\ncontent-type: ${file.type}\r\n\r\n`,
          'utf8',
        ),
      );
      parts.push(file.data);
      parts.push(Buffer.from('\r\n', 'utf8'));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
    return {
      payload: Buffer.concat(parts),
      contentType: `multipart/form-data; boundary=${boundary}`,
    };
  }

  async function createProject(
    app: Awaited<ReturnType<typeof buildControlCenterServer>>,
    name: string,
    port: number = TEST_PORT,
  ) {
    const { sessionToken, csrf } = await bootstrapSession(app, port);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/projects',
      headers: {
        host: canonicalHost(port),
        origin: canonicalOrigin(port),
        'x-sapilume-web-session': sessionToken,
        'x-sapilume-csrf': csrf,
        'content-type': 'application/json',
      },
      payload: { name },
    });
    expect(response.statusCode).toBe(200);
    const projectId = (response.json() as { projects: Array<{ projectId: string; name: string }> }).projects.find(
      (project) => project.name === name,
    )?.projectId as string;
    return { sessionToken, csrf, projectId };
  }

  function importHeaders(
    session: { sessionToken: string; csrf: string },
    contentType: string,
    port: number = TEST_PORT,
  ) {
    return {
      host: canonicalHost(port),
      origin: canonicalOrigin(port),
      'x-sapilume-web-session': session.sessionToken,
      'x-sapilume-csrf': session.csrf,
      'content-type': contentType,
    };
  }

  it('imports a real markdown file through the browser session and replays it', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const session = await createProject(app, 'Import Alpha');
    const text = '# 导入测试\n\n第一段 body\n';
    const fileData = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);
    const body = multipartPayload(
      { projectId: session.projectId, importRequestId: 'e2e-import-1', mode: 'IMPORT_ONLY' },
      { name: 'notes.md', type: 'text/markdown', data: fileData },
    );
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: importHeaders(session, body.contentType),
      payload: body.payload,
    });
    expect(response.statusCode).toBe(200);
    const result = response.json() as Record<string, unknown>;
    expect(result).toMatchObject({
      outcome: 'COMMITTED',
      projectId: session.projectId,
      mode: 'IMPORT_ONLY',
      transformCode: 'UTF8_BOM_STRIPPED',
      originalByteLength: fileData.length,
      canonicalByteLength: fileData.length - 3,
    });
    expect(JSON.stringify(result)).not.toContain('notes.md');
    const dataUses = result['dataUses'] as Array<{ useKind: string; grants: unknown[] }>;
    expect(
      dataUses.find((overview) => overview.useKind === 'MANUAL_FILE_IMPORT')?.grants,
    ).toHaveLength(1);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: importHeaders(session, body.contentType),
      payload: body.payload,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({
      outcome: 'REPLAYED',
      sourceId: result['sourceId'],
      sourceRevisionId: result['sourceRevisionId'],
    });
    await app.close();
  });

  it('rejects a delayed manual-import replay after the user deletes its Source', async () => {
    const options = await makeServerOptions(db);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const session = await createProject(app, 'Deleted import replay');
    const body = multipartPayload(
      { projectId: session.projectId, importRequestId: 'deleted-import-replay', mode: 'IMPORT_ONLY' },
      { name: 'deleted.md', type: 'text/markdown', data: Buffer.from('# deleted import', 'utf8') },
    );
    const imported = await app.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: importHeaders(session, body.contentType),
      payload: body.payload,
    });
    expect(imported.statusCode).toBe(200);
    const sourceId = (imported.json() as { sourceId: string }).sourceId;
    const deletion = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sources/${encodeURIComponent(sourceId)}`,
      headers: {
        host: canonicalHost(TEST_PORT),
        origin: canonicalOrigin(TEST_PORT),
        'x-sapilume-web-session': session.sessionToken,
        'x-sapilume-csrf': session.csrf,
        'content-type': 'application/json',
      },
      payload: { projectId: session.projectId, expectedSourceGeneration: 1, confirm: true },
    });
    expect(deletion.statusCode).toBe(200);
    expect(deletion.json()).toMatchObject({ completed: true });

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: importHeaders(session, body.contentType),
      payload: body.payload,
    });
    expect(replay.statusCode).toBe(409);
    expect(replay.json()).toMatchObject({ error: { code: 'SOURCE_FILE_IMPORT_DELETED' } });
    expect(db.get('SELECT source_id FROM se_sources WHERE source_id = ?', sourceId)).toBeUndefined();
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_deleted_file_import_requests')?.n,
    ).toBe(1);
    await app.close();
  });

  it('rejects the import route without a web session or CSRF token', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const session = await createProject(app, 'Guarded');
    const body = multipartPayload(
      { projectId: session.projectId, importRequestId: 'guarded-1', mode: 'IMPORT_ONLY' },
      { name: 'a.txt', type: 'text/plain', data: Buffer.from('hello', 'utf8') },
    );
    const noSession = await app.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: { host: canonicalHost(TEST_PORT), origin: canonicalOrigin(TEST_PORT), 'content-type': body.contentType },
      payload: body.payload,
    });
    expect(noSession.statusCode).toBe(401);
    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: {
        host: canonicalHost(TEST_PORT),
        origin: canonicalOrigin(TEST_PORT),
        'x-sapilume-web-session': session.sessionToken,
        'content-type': body.contentType,
      },
      payload: body.payload,
    });
    expect(noCsrf.statusCode).toBe(403);
    await app.close();
  });

  it('rejects a wrong extension, a MIME mismatch and unknown fields', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const session = await createProject(app, 'Types');
    const cases: Array<{ fields: Record<string, string>; file: { name: string; type: string; data: Buffer } | null }> = [
      {
        fields: { projectId: session.projectId, importRequestId: 'type-1', mode: 'IMPORT_ONLY' },
        file: { name: 'image.png', type: 'image/png', data: Buffer.from('PNG', 'utf8') },
      },
      {
        fields: { projectId: session.projectId, importRequestId: 'type-2', mode: 'IMPORT_ONLY' },
        file: { name: 'notes.md', type: 'image/png', data: Buffer.from('# x', 'utf8') },
      },
      {
        fields: { projectId: session.projectId, importRequestId: 'type-3', mode: 'IMPORT_ONLY', path: '/etc/passwd' },
        file: { name: 'a.txt', type: 'text/plain', data: Buffer.from('x', 'utf8') },
      },
      {
        fields: { projectId: session.projectId, importRequestId: 'type-4' },
        file: { name: 'a.txt', type: 'text/plain', data: Buffer.from('x', 'utf8') },
      },
    ];
    for (const testCase of cases) {
      const body = multipartPayload(testCase.fields, testCase.file);
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/sources/files',
        headers: importHeaders(session, body.contentType),
        payload: body.payload,
      });
      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'SOURCE_FILE_IMPORT_INVALID',
      );
    }
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_import_operations')?.n).toBe(0);
    await app.close();
  });

  it('IMPORT_AND_DISTILL commits the import and enqueues the real chunked DISTILL operation', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const session = await createProject(app, 'Distill');
    const body = multipartPayload(
      { projectId: session.projectId, importRequestId: 'distill-1', mode: 'IMPORT_AND_DISTILL' },
      { name: 'a.txt', type: 'text/plain', data: Buffer.from('hello', 'utf8') },
    );
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: importHeaders(session, body.contentType),
      payload: body.payload,
    });
    expect(response.statusCode).toBe(200);
    const payload = response.json() as {
      mode: string;
      distillationOperationId: string | null;
      sourceRevisionId: string;
    };
    expect(payload.mode).toBe('IMPORT_AND_DISTILL');
    expect(payload.distillationOperationId).not.toBeNull();
    const operation = db.get<{ state: string }>(
      'SELECT state FROM cg_operations WHERE operation_id = ?',
      payload.distillationOperationId as string,
    );
    expect(operation?.state).toBe('received');
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_import_operations')?.n).toBe(1);
    await app.close();
  });

  it('never persists or echoes a path-traversal file name', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const session = await createProject(app, 'Traversal');
    const body = multipartPayload(
      { projectId: session.projectId, importRequestId: 'traversal-1', mode: 'IMPORT_ONLY' },
      { name: '../../etc/passwd.md', type: 'text/markdown', data: Buffer.from('# safe', 'utf8') },
    );
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: importHeaders(session, body.contentType),
      payload: body.payload,
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.stringify(response.json())).not.toContain('passwd');
    const fileSource = db.get<Record<string, unknown>>(
      'SELECT * FROM se_file_sources LIMIT 1',
    );
    expect(JSON.stringify(fileSource)).not.toContain('passwd');
    await app.close();
  });

  it('enforces the HOT effective size limit from the ConfigurationCatalog', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const session = await createProject(app, 'Sized');
    // Lower the effective limit to 1 MiB through the typed configuration route.
    const change = await app.inject({
      method: 'POST',
      url: '/api/v1/configuration/changes',
      headers: {
        host: canonicalHost(TEST_PORT),
        origin: canonicalOrigin(TEST_PORT),
        'x-sapilume-web-session': session.sessionToken,
        'x-sapilume-csrf': session.csrf,
        'content-type': 'application/json',
      },
      payload: { changes: [{ key: 'file.max_size_mib', value: 1, expectedRevision: 0 }] },
    });
    expect(change.statusCode).toBe(200);

    const overLimit = Buffer.alloc(1024 * 1024 + 1, 0x61);
    const body = multipartPayload(
      { projectId: session.projectId, importRequestId: 'too-big-1', mode: 'IMPORT_ONLY' },
      { name: 'big.txt', type: 'text/plain', data: overLimit },
    );
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: importHeaders(session, body.contentType),
      payload: body.payload,
    });
    expect(response.statusCode).toBe(413);
    expect((response.json() as { error: { code: string } }).error.code).toBe('FILE_TOO_LARGE');
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_import_operations')?.n).toBe(0);

    const atLimit = Buffer.alloc(1024 * 1024, 0x62);
    const ok = multipartPayload(
      { projectId: session.projectId, importRequestId: 'at-limit-1', mode: 'IMPORT_ONLY' },
      { name: 'ok.txt', type: 'text/plain', data: atLimit },
    );
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: importHeaders(session, ok.contentType),
      payload: ok.payload,
    });
    expect(accepted.statusCode).toBe(200);
    await app.close();
  });

  it('accepts exactly 10 MiB, rejects 10 MiB + 1 byte with FILE_TOO_LARGE, and never commits an aborted upload', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const session = await createProject(app, 'Bounded');
    const exact = Buffer.alloc(10 * 1024 * 1024, 0x63);
    const exactBody = multipartPayload(
      { projectId: session.projectId, importRequestId: 'exact-10mib', mode: 'IMPORT_ONLY' },
      { name: 'exact.txt', type: 'text/plain', data: exact },
    );
    const exactResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: importHeaders(session, exactBody.contentType),
      payload: exactBody.payload,
    });
    expect(exactResponse.statusCode).toBe(200);
    expect(exactResponse.json()).toMatchObject({
      outcome: 'COMMITTED',
      transformCode: 'IDENTITY',
      canonicalByteLength: 10 * 1024 * 1024,
    });

    const overHard = Buffer.alloc(10 * 1024 * 1024 + 1, 0x64);
    const overBody = multipartPayload(
      { projectId: session.projectId, importRequestId: 'over-10mib', mode: 'IMPORT_ONLY' },
      { name: 'over.txt', type: 'text/plain', data: overHard },
    );
    const overResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: importHeaders(session, overBody.contentType),
      payload: overBody.payload,
    });
    expect(overResponse.statusCode).toBe(413);
    expect((overResponse.json() as { error: { code: string } }).error.code).toBe('FILE_TOO_LARGE');
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM se_import_operations WHERE import_request_id = 'over-10mib'",
      )?.n,
    ).toBe(0);
    await app.close();

    // 断流: the client destroys the socket mid-upload; a partial file is
    // never committed.
    const liveApp = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT + 1,
    });
    await liveApp.listen({ host: '127.0.0.1', port: TEST_PORT + 1 });
    const liveSession = await createProject(liveApp, 'Aborted', TEST_PORT + 1);
    const abortBody = multipartPayload(
      { projectId: liveSession.projectId, importRequestId: 'aborted-1', mode: 'IMPORT_ONLY' },
      { name: 'partial.txt', type: 'text/plain', data: Buffer.alloc(1024 * 1024, 0x65) },
    );
    const headerBlock = Buffer.from(
      `POST /api/v1/sources/files HTTP/1.1\r\n` +
        `host: ${canonicalHost(TEST_PORT + 1)}\r\n` +
        `origin: ${canonicalOrigin(TEST_PORT + 1)}\r\n` +
        `x-sapilume-web-session: ${liveSession.sessionToken}\r\n` +
        `x-sapilume-csrf: ${liveSession.csrf}\r\n` +
        `content-type: ${abortBody.contentType}\r\n` +
        `content-length: ${abortBody.payload.length}\r\n` +
        `connection: close\r\n\r\n`,
      'utf8',
    );
    await new Promise<void>((resolveAbort) => {
      const socket = createConnection({ host: '127.0.0.1', port: TEST_PORT + 1 }, () => {
        socket.write(headerBlock);
        socket.write(abortBody.payload.subarray(0, 128 * 1024), () => {
          socket.destroy();
          resolveAbort();
        });
      });
      socket.on('error', () => undefined);
    });
    // The aborted request must not commit anything; prove the server is done
    // with it by completing a fresh authenticated import afterwards.
    const proof = multipartPayload(
      { projectId: liveSession.projectId, importRequestId: 'proof-after-abort', mode: 'IMPORT_ONLY' },
      { name: 'proof.txt', type: 'text/plain', data: Buffer.from('proof', 'utf8') },
    );
    const proofResponse = await liveApp.inject({
      method: 'POST',
      url: '/api/v1/sources/files',
      headers: importHeaders(liveSession, proof.contentType, TEST_PORT + 1),
      payload: proof.payload,
    });
    expect(proofResponse.statusCode).toBe(200);
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM se_import_operations WHERE import_request_id = 'aborted-1'",
      )?.n,
    ).toBe(0);
    await liveApp.close();
  });

  it('requires a web session for the configuration and model profile reads', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    for (const url of [
      '/api/v1/configuration/catalog',
      '/api/v1/configuration/effective',
      '/api/v1/configuration/history?key=file.max_size_mib',
      '/api/v1/model-profiles/llm',
    ]) {
      const response = await app.inject({
        method: 'GET',
        url,
        headers: { host: canonicalHost(TEST_PORT) },
      });
      expect(response.statusCode, url).toBe(401);
      expect((response.json() as { error: { code: string } }).error.code, url).toBe(
        'WEB_SESSION_INVALID',
      );
    }
    await app.close();
  });

  it('grants and revokes a scoped use through the API with refreshed overviews', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const headers = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    const granted = await app.inject({
      method: 'POST',
      url: '/api/v1/data-use-grants',
      headers,
      payload: { useKind: 'CONTEXT_DELIVERY' },
    });
    expect(granted.statusCode).toBe(200);
    const grantedBody = granted.json() as {
      dataUses: Array<{
        useKind: string;
        generation: number;
        grants: Array<{ permissionId: string; state: string; generation: number }>;
      }>;
    };
    const context = grantedBody.dataUses.find((overview) => overview.useKind === 'CONTEXT_DELIVERY');
    expect(context?.generation).toBe(2);
    expect(context?.grants).toHaveLength(1);
    expect(context?.grants[0]).toMatchObject({ state: 'active', generation: 2 });
    // The four uses stay independent.
    expect(
      grantedBody.dataUses.find((overview) => overview.useKind === 'NEW_CONVERSATION_CAPTURE')
        ?.grants,
    ).toHaveLength(0);

    const revoked = await app.inject({
      method: 'POST',
      url: '/api/v1/data-use-grants/revoke',
      headers,
      payload: { permissionId: context?.grants[0]?.permissionId },
    });
    expect(revoked.statusCode).toBe(200);
    const revokedBody = revoked.json() as typeof grantedBody;
    const revokedContext = revokedBody.dataUses.find(
      (overview) => overview.useKind === 'CONTEXT_DELIVERY',
    );
    expect(revokedContext?.generation).toBe(3);
    expect(revokedContext?.grants[0]).toMatchObject({ state: 'revoked', generation: 3 });

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/data-use-grants/revoke',
      headers,
      payload: { permissionId: 'missing-grant' },
    });
    expect(unknown.statusCode).toBe(404);
    const unknownProject = await app.inject({
      method: 'POST',
      url: '/api/v1/data-use-grants',
      headers,
      payload: { useKind: 'NEW_CONVERSATION_CAPTURE', projectId: 'missing-project' },
    });
    expect(unknownProject.statusCode).toBe(404);
    await app.close();
  });

  it('serves the configuration catalog, applies a CAS change and keeps history honest', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const writeHeaders = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    const readHeaders = {
      host: canonicalHost(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
    };
    const catalogResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/configuration/catalog',
      headers: readHeaders,
    });
    expect(catalogResponse.statusCode).toBe(200);
    expect(catalogResponse.json()).toMatchObject({
      entries: [
        {
          key: 'file.max_size_mib',
          owner: 'source-evidence',
          unit: 'MiB',
          applyMode: 'HOT',
          defaultValue: 10,
          hardMinimum: 1,
          hardMaximum: 10,
          savedValue: null,
          effectiveValue: 10,
          revision: 0,
        },
        {
          key: 'cognition.model.timeout_ms',
          owner: 'cognition-model',
          unit: 'ms',
          applyMode: 'NEXT_OPERATION',
          defaultValue: 30000,
          hardMinimum: 1000,
          hardMaximum: 120000,
          savedValue: null,
          effectiveValue: 30000,
          revision: 0,
        },
        {
          key: 'cognition.interpretation.max_rounds',
          owner: 'cognition',
          applyMode: 'NEXT_OPERATION',
          defaultValue: 3,
          hardMinimum: 1,
          hardMaximum: 3,
          savedValue: null,
          effectiveValue: 3,
          revision: 0,
        },
        {
          key: 'cognition.model.total_attempts',
          owner: 'cognition',
          applyMode: 'NEXT_OPERATION',
          defaultValue: 3,
          savedValue: null,
          effectiveValue: 3,
        },
        {
          key: 'cognition.model.structured_repair',
          owner: 'cognition',
          applyMode: 'NEXT_OPERATION',
          defaultValue: 1,
          savedValue: null,
          effectiveValue: 1,
        },
        {
          key: 'cognition.model.concurrency',
          owner: 'cognition-model-runner',
          applyMode: 'NEXT_OPERATION',
          defaultValue: 1,
          savedValue: null,
          effectiveValue: 1,
        },
        {
          key: 'cognition.semantic_rebase.max',
          owner: 'cognition',
          applyMode: 'NEXT_OPERATION',
          defaultValue: 2,
          hardMinimum: 0,
          hardMaximum: 2,
          savedValue: null,
          effectiveValue: 2,
        },
        {
          key: 'distillation.target_input_tokens',
          owner: 'cognition',
          applyMode: 'NEXT_OPERATION',
          defaultMode: 'AUTO',
          defaultValue: null,
          hardMinimum: 512,
          hardMaximum: 16384,
          savedValue: null,
          effectiveValue: null,
        },
        {
          key: 'distillation.system_reserve_tokens',
          owner: 'cognition',
          defaultMode: 'AUTO',
          defaultValue: 1024,
          savedValue: null,
          effectiveValue: 1024,
        },
        {
          key: 'distillation.output_reserve_tokens',
          owner: 'cognition',
          defaultMode: 'AUTO',
          defaultValue: 2048,
          savedValue: null,
          effectiveValue: 2048,
        },
        {
          key: 'distillation.overlap_tokens',
          owner: 'cognition',
          defaultMode: 'AUTO',
          defaultValue: null,
          savedValue: null,
          effectiveValue: null,
        },
        {
          key: 'distillation.max_parallel_chunks',
          owner: 'cognition',
          defaultMode: 'AUTO',
          defaultValue: 1,
          savedValue: null,
          effectiveValue: 1,
        },
        {
          key: 'context.hard_timeout_ms',
          owner: 'context',
          unit: 'ms',
          applyMode: 'NEXT_RUN',
          defaultValue: 1500,
          hardMinimum: 250,
          hardMaximum: 1500,
          savedValue: null,
          effectiveValue: 1500,
          revision: 0,
        },
        {
          key: 'context.output_budget_chars',
          owner: 'context',
          unit: 'chars',
          applyMode: 'NEXT_RUN',
          defaultValue: 2200,
          hardMinimum: 256,
          hardMaximum: 2200,
          savedValue: null,
          effectiveValue: 2200,
          revision: 0,
        },
        {
          key: 'context.max_items',
          owner: 'context',
          unit: 'items',
          applyMode: 'NEXT_RUN',
          defaultValue: 20,
          hardMinimum: 1,
          hardMaximum: 20,
          savedValue: null,
          effectiveValue: 20,
          revision: 0,
        },
        {
          key: 'context.pack_receipt_retention_days',
          owner: 'context',
          unit: 'days',
          applyMode: 'HOT',
          defaultValue: 30,
          hardMinimum: 1,
          hardMaximum: 30,
          savedValue: null,
          effectiveValue: 30,
          revision: 0,
        },
      ],
    });

    const changed = await app.inject({
      method: 'POST',
      url: '/api/v1/configuration/changes',
      headers: writeHeaders,
      payload: { changes: [{ key: 'file.max_size_mib', value: 7, expectedRevision: 0 }] },
    });
    expect(changed.statusCode).toBe(200);
    const changedEntries = (changed.json() as { entries: Array<Record<string, unknown>> }).entries;
    expect(changedEntries.find((entry) => entry['key'] === 'file.max_size_mib')).toMatchObject({
      savedValue: 7,
      effectiveValue: 7,
      revision: 1,
    });

    const stale = await app.inject({
      method: 'POST',
      url: '/api/v1/configuration/changes',
      headers: writeHeaders,
      payload: { changes: [{ key: 'file.max_size_mib', value: 9, expectedRevision: 0 }] },
    });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { error: { code: string } }).error.code).toBe(
      'CONFIGURATION_REVISION_CONFLICT',
    );
    const effective = await app.inject({
      method: 'GET',
      url: '/api/v1/configuration/effective',
      headers: readHeaders,
    });
    const effectiveEntries = (
      effective.json() as { entries: Array<Record<string, unknown>> }
    ).entries;
    expect(effectiveEntries.find((entry) => entry['key'] === 'file.max_size_mib')).toMatchObject({
      effectiveValue: 7,
      revision: 1,
    });

    const history = await app.inject({
      method: 'GET',
      url: '/api/v1/configuration/history?key=file.max_size_mib',
      headers: readHeaders,
    });
    expect(history.json()).toMatchObject({
      revisions: [
        { value: 7, expectedRevision: 0, appliedRevision: 1, result: 'applied' },
        { value: null, expectedRevision: 0, appliedRevision: 1, result: 'rejected' },
      ],
    });

    const unknownKey = await app.inject({
      method: 'POST',
      url: '/api/v1/configuration/changes',
      headers: writeHeaders,
      payload: { changes: [{ key: 'dl_data_use_grants', value: 1, expectedRevision: 0 }] },
    });
    expect(unknownKey.statusCode).toBe(404);

    const reset = await app.inject({
      method: 'POST',
      url: '/api/v1/configuration/reset',
      headers: writeHeaders,
      payload: { key: 'file.max_size_mib', expectedRevision: 1 },
    });
    expect(reset.statusCode).toBe(200);
    const resetEntries = (reset.json() as { entries: Array<Record<string, unknown>> }).entries;
    expect(resetEntries.find((entry) => entry['key'] === 'file.max_size_mib')).toMatchObject({
      savedValue: null,
      effectiveValue: 10,
      revision: 2,
    });
    await app.close();
  });

  it('creates and reads back an LLM candidate without ever exposing the secret', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const writeHeaders = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    const secret = 'sk-test-secret-never-echoed-0123456789';
    const created = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-profiles/llm',
      headers: writeHeaders,
      payload: {
        endpointUrl: 'http://localhost:11434/v1/chat/completions',
        modelId: 'qwen3-local',
        credential: { action: 'set', secret },
        inputBudgetTokens: 4096,
        outputBudgetTokens: 1024,
      },
    });
    expect(created.statusCode).toBe(200);
    const createdBody = created.json() as { profile: Record<string, unknown> };
    expect(createdBody.profile).toMatchObject({
      adapterKind: 'OPENAI_COMPATIBLE',
      processingLocation: 'LOCAL',
      credentialSet: true,
      state: 'candidate',
      generation: 1,
    });
    expect(createdBody.profile['credentialFingerprint']).toMatch(/^sha256:/);
    expect(JSON.stringify(createdBody)).not.toContain(secret);

    const read = await app.inject({
      method: 'GET',
      url: '/api/v1/model-profiles/llm',
      headers: { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken },
    });
    expect(JSON.stringify(read.json())).not.toContain(secret);
    expect((read.json() as { profile: Record<string, unknown> }).profile).toMatchObject({
      processingLocation: 'LOCAL',
      generation: 1,
    });

    // The secret sits only in the credential store; SQLite carries ref+fingerprint.
    const row = db.get<{ credential_ref: string | null; credential_fingerprint: string | null }>(
      'SELECT credential_ref, credential_fingerprint FROM uc_cognition_model_profiles LIMIT 1',
    );
    expect(row?.credential_ref).toEqual(expect.any(String));
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(lastCredentialsStore).not.toBeNull();
    const stored = await lastCredentialsStore?.read(
      TEST_LLM_CREDENTIAL_SERVICE,
      row?.credential_ref as string,
    );
    expect(stored).toBe(secret);

    // Editing bumps the profile generation; a REMOTE endpoint requires HTTPS.
    const edited = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-profiles/llm',
      headers: writeHeaders,
      payload: {
        profileId: createdBody.profile['profileId'],
        endpointUrl: 'https://api.example.com/v1/chat/completions',
        modelId: 'remote-model',
        credential: { action: 'keep' },
        inputBudgetTokens: 4096,
        outputBudgetTokens: 1024,
      },
    });
    expect(edited.statusCode).toBe(200);
    expect((edited.json() as { profile: Record<string, unknown> }).profile).toMatchObject({
      processingLocation: 'REMOTE',
      generation: 2,
    });

    const insecureRemote = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-profiles/llm',
      headers: writeHeaders,
      payload: {
        profileId: createdBody.profile['profileId'],
        endpointUrl: 'http://api.example.com/v1/chat/completions',
        modelId: 'remote-model',
        credential: { action: 'keep' },
        inputBudgetTokens: 4096,
        outputBudgetTokens: 1024,
      },
    });
    expect(insecureRemote.statusCode).toBe(400);

    const keepWithoutProfile = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-profiles/llm',
      headers: writeHeaders,
      payload: {
        profileId: 'missing-profile',
        endpointUrl: 'http://localhost:11434/v1/chat/completions',
        modelId: 'x',
        credential: { action: 'keep' },
        inputBudgetTokens: 4096,
        outputBudgetTokens: 1024,
      },
    });
    expect(keepWithoutProfile.statusCode).toBe(404);
    await app.close();
  });

  it('walks candidate → smoke → activate through the real routes against a contract server', async () => {
    const contract = await startModelContractServer('valid');
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const writeHeaders = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    const created = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-profiles/llm',
      headers: writeHeaders,
      payload: {
        endpointUrl: `${contract.baseUrl}/v1/chat/completions`,
        modelId: 'qwen3-synthetic',
        credential: { action: 'clear' },
        inputBudgetTokens: 4096,
        outputBudgetTokens: 1024,
      },
    });
    expect(created.statusCode).toBe(200);
    const profileId = (created.json() as { profile: { profileId: string } }).profile.profileId;

    const smoked = await app.inject({
      method: 'POST',
      url: '/api/v1/model-profiles/llm/smoke',
      headers: writeHeaders,
      payload: { profileId, expectedGeneration: 1 },
    });
    expect(smoked.statusCode).toBe(200);
    expect((smoked.json() as { profile: Record<string, unknown> }).profile).toMatchObject({
      state: 'verified',
      generation: 1,
      verifiedAtMs: expect.any(Number),
    });
    expect(contract.requestCount).toBe(1);

    const verifiedRead = await app.inject({
      method: 'GET',
      url: '/api/v1/model-profiles/llm',
      headers: { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken },
    });
    expect((verifiedRead.json() as { profile: Record<string, unknown> }).profile).toMatchObject({
      profileId,
      state: 'verified',
      generation: 1,
    });

    const activated = await app.inject({
      method: 'POST',
      url: '/api/v1/model-profiles/llm/activate',
      headers: writeHeaders,
      payload: { profileId, expectedGeneration: 1 },
    });
    expect(activated.statusCode).toBe(200);
    expect((activated.json() as { profile: Record<string, unknown> }).profile).toMatchObject({
      state: 'active',
      generation: 1,
      remoteProcessingGranted: null,
    });

    const read = await app.inject({
      method: 'GET',
      url: '/api/v1/model-profiles/llm',
      headers: { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken },
    });
    expect((read.json() as { profile: Record<string, unknown> }).profile).toMatchObject({
      state: 'active',
    });
    await app.close();
    await contract.stop();
  });

  it('maps smoke/activate failures to honest in-place codes and never swaps the old active', async () => {
    const contract = await startModelContractServer('error');
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const writeHeaders = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/model-profiles/llm/smoke',
      headers: writeHeaders,
      payload: { profileId: 'missing-profile' },
    });
    expect(missing.statusCode).toBe(404);

    const created = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-profiles/llm',
      headers: writeHeaders,
      payload: {
        endpointUrl: `${contract.baseUrl}/v1/chat/completions`,
        modelId: 'qwen3-synthetic',
        credential: { action: 'clear' },
        inputBudgetTokens: 4096,
        outputBudgetTokens: 1024,
      },
    });
    const profileId = (created.json() as { profile: { profileId: string } }).profile.profileId;

    // The endpoint fails every attempt: 502 transient, three bounded requests, still a candidate.
    const smoked = await app.inject({
      method: 'POST',
      url: '/api/v1/model-profiles/llm/smoke',
      headers: writeHeaders,
      payload: { profileId },
    });
    expect(smoked.statusCode).toBe(502);
    expect((smoked.json() as { error: { code: string } }).error.code).toBe('MODEL_HTTP_TRANSIENT');
    expect(contract.requestCount).toBe(3);

    const premature = await app.inject({
      method: 'POST',
      url: '/api/v1/model-profiles/llm/activate',
      headers: writeHeaders,
      payload: { profileId, expectedGeneration: 1 },
    });
    expect(premature.statusCode).toBe(409);
    expect((premature.json() as { error: { code: string } }).error.code).toBe(
      'MODEL_PROFILE_VERIFICATION_STALE',
    );

    contract.mode = 'valid';
    const verified = await app.inject({
      method: 'POST',
      url: '/api/v1/model-profiles/llm/smoke',
      headers: writeHeaders,
      payload: { profileId },
    });
    expect(verified.statusCode).toBe(200);
    const staleGeneration = await app.inject({
      method: 'POST',
      url: '/api/v1/model-profiles/llm/activate',
      headers: writeHeaders,
      payload: { profileId, expectedGeneration: 7 },
    });
    expect(staleGeneration.statusCode).toBe(409);
    expect((staleGeneration.json() as { error: { code: string } }).error.code).toBe(
      'MODEL_PROFILE_GENERATION_CONFLICT',
    );
    await app.close();
    await contract.stop();
  });

  it('enforces the exact model-processing grant boundary (S-4)', async () => {
    const app = buildControlCenterServer({
      ...(await makeServerOptions(db)),
      port: TEST_PORT,
    });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const writeHeaders = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    // A wildcard model-processing grant (no provider/location/generation) is rejected.
    const wildcard = await app.inject({
      method: 'POST',
      url: '/api/v1/data-use-grants',
      headers: writeHeaders,
      payload: { useKind: 'COGNITION_MODEL_PROCESSING' },
    });
    expect(wildcard.statusCode).toBe(400);
    // Model dimensions on a non-model use kind are rejected too.
    const misplaced = await app.inject({
      method: 'POST',
      url: '/api/v1/data-use-grants',
      headers: writeHeaders,
      payload: {
        useKind: 'NEW_CONVERSATION_CAPTURE',
        processingLocation: 'REMOTE',
        providerId: 'some-profile',
        profileGeneration: 1,
      },
    });
    expect(misplaced.statusCode).toBe(400);

    const unknownProvider = await app.inject({
      method: 'POST',
      url: '/api/v1/data-use-grants',
      headers: writeHeaders,
      payload: {
        useKind: 'COGNITION_MODEL_PROCESSING',
        processingLocation: 'REMOTE',
        providerId: 'missing-profile',
        profileGeneration: 1,
      },
    });
    expect(unknownProvider.statusCode).toBe(404);

    const created = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-profiles/llm',
      headers: writeHeaders,
      payload: {
        endpointUrl: 'https://models.example.com/v1/chat/completions',
        modelId: 'remote-model',
        credential: { action: 'clear' },
        inputBudgetTokens: 4096,
        outputBudgetTokens: 1024,
      },
    });
    const profile = (created.json() as { profile: { profileId: string } }).profile;

    const staleGeneration = await app.inject({
      method: 'POST',
      url: '/api/v1/data-use-grants',
      headers: writeHeaders,
      payload: {
        useKind: 'COGNITION_MODEL_PROCESSING',
        processingLocation: 'REMOTE',
        providerId: profile.profileId,
        profileGeneration: 9,
      },
    });
    expect(staleGeneration.statusCode).toBe(409);

    const exact = await app.inject({
      method: 'POST',
      url: '/api/v1/data-use-grants',
      headers: writeHeaders,
      payload: {
        useKind: 'COGNITION_MODEL_PROCESSING',
        processingLocation: 'REMOTE',
        providerId: profile.profileId,
        profileGeneration: 1,
      },
    });
    expect(exact.statusCode).toBe(200);
    const modelUse = (
      exact.json() as {
        dataUses: Array<{
          useKind: string;
          grants: Array<Record<string, unknown>>;
        }>;
      }
    ).dataUses.find((overview) => overview.useKind === 'COGNITION_MODEL_PROCESSING');
    expect(modelUse?.grants).toHaveLength(1);
    expect(modelUse?.grants[0]).toMatchObject({
      state: 'active',
      processingLocation: 'REMOTE',
      providerId: profile.profileId,
      profileGeneration: 1,
    });
    await app.close();
  });
});

describe('F1-09 cognition-space read routes', () => {
  let dir: string;
  let db: SqliteDatabase;
  const TEST_PORT = 23209;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-f109-server-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves project-scoped projection metadata and rejects an unknown source without writes', async () => {
    const options = await makeServerOptions(db);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const project = await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/projects',
      headers: {
        host: canonicalHost(TEST_PORT),
        origin: canonicalOrigin(TEST_PORT),
        'x-sapilume-web-session': sessionToken,
        'x-sapilume-csrf': csrf,
        'content-type': 'application/json',
      },
      payload: { name: 'Projection' },
    });
    const projectId = (project.json() as { projects: Array<{ projectId: string; name: string }> }).projects
      .find((item) => item.name === 'Projection')!.projectId;
    const headers = { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken };

    const sources = await app.inject({ method: 'GET', url: `/api/v1/sources?projectId=${projectId}`, headers });
    const workshop = await app.inject({ method: 'GET', url: `/api/v1/cognition-operations?projectId=${projectId}`, headers });
    const hive = await app.inject({ method: 'GET', url: `/api/v1/cognition-hive/tiles?projectId=${projectId}`, headers });
    const diagnostics = await app.inject({ method: 'GET', url: '/api/v1/diagnostics/f1', headers });
    const recheck = await app.inject({
      method: 'POST',
      url: '/api/v1/diagnostics/recheck',
      headers: {
        ...headers,
        origin: canonicalOrigin(TEST_PORT),
        'x-sapilume-csrf': csrf,
        'content-type': 'application/json',
      },
      payload: {},
    });

    expect(sources.json()).toMatchObject({ projectId, rows: [], readModel: { schemaVersion: 2 } });
    expect(workshop.json()).toMatchObject({ projectId, rows: [], readModel: { schemaVersion: 2 } });
    expect(hive.json()).toMatchObject({ projectId, cells: [], edges: [], layoutVersion: 1 });
    expect(diagnostics.json()).toMatchObject({ readModels: { sources: { schemaVersion: 2 }, workshop: { schemaVersion: 2 }, hive: { schemaVersion: 2 } } });
    expect(recheck.statusCode, recheck.body).toBe(200);
    expect(recheck.json()).toMatchObject({
      checkedAtMs: expect.any(Number),
      database: { quickCheck: 'OK', foreignKeyViolations: 0 },
      diagnostics: { coreVersion: expect.any(String) },
    });
    const successfulRecheck = options.diagnosticsReadModel.recheck.bind(options.diagnosticsReadModel);
    for (const code of [
      'DIAGNOSTICS_QUICK_CHECK_FAILED',
      'DIAGNOSTICS_FOREIGN_KEY_CHECK_FAILED',
    ] as const) {
      options.diagnosticsReadModel.recheck = () => {
        throw new DiagnosticsCheckFailed(code);
      };
      const failedRecheck = await app.inject({
        method: 'POST',
        url: '/api/v1/diagnostics/recheck',
        headers: {
          ...headers,
          origin: canonicalOrigin(TEST_PORT),
          'x-sapilume-csrf': csrf,
          'content-type': 'application/json',
        },
        payload: {},
      });
      expect(failedRecheck.statusCode, failedRecheck.body).toBe(500);
      expect(failedRecheck.json()).toMatchObject({ error: { code } });
    }
    options.diagnosticsReadModel.recheck = successfulRecheck;

    db.exec(`
      INSERT INTO app_source_library_rows (
        source_id, project_id, source_kind, latest_revision_id, latest_revision_seq, latest_revision_kind,
        received_at_ms, source_generation, evidence_span_count, referenced_operation_count, coverage_state, row_updated_at_ms
      ) VALUES
        ('source-newer', '${projectId}', 'AGENT_CONVERSATION', 'revision-newer', 1, 'USER_PROMPT_SUBMITTED', 20, 1, 1, 0, 'WAITING', 20),
        ('source-older', '${projectId}', 'AGENT_CONVERSATION', 'revision-older', 1, 'USER_PROMPT_SUBMITTED', 10, 1, 1, 0, 'WAITING', 10),
        ('source-failed', '${projectId}', 'MANUAL_FILE', 'revision-failed', 1, 'FILE_IMPORTED', 5, 1, 1, 0, 'FAILED', 5);
    `);
    const firstPage = await app.inject({ method: 'GET', url: `/api/v1/sources?projectId=${projectId}&limit=1`, headers });
    const firstPageBody = firstPage.json() as { rows: Array<{ sourceId: string }>; nextCursor: string | null };
    const secondPage = await app.inject({
      method: 'GET',
      url: `/api/v1/sources?projectId=${projectId}&limit=1&cursor=${encodeURIComponent(firstPageBody.nextCursor!)}`,
      headers,
    });
    expect(firstPageBody).toMatchObject({ rows: [{ sourceId: 'source-newer' }] });
    expect(firstPageBody.nextCursor).not.toBeNull();
    expect(secondPage.json()).toMatchObject({ rows: [{ sourceId: 'source-older' }] });
    const failedSources = await app.inject({ method: 'GET', url: `/api/v1/sources?projectId=${projectId}&coverageState=FAILED`, headers });
    expect(failedSources.json()).toMatchObject({ rows: [{ sourceId: 'source-failed', coverageState: 'FAILED' }] });

    let synchronousCatchUps = 0;
    const synchronizeForRead = options.readModelMaintenance.synchronizeForRead.bind(options.readModelMaintenance);
    options.readModelMaintenance.synchronizeForRead = (limit) => {
      synchronousCatchUps += 1;
      return synchronizeForRead(limit);
    };
    const emptyFilter = await app.inject({
      method: 'GET',
      url: `/api/v1/sources?projectId=${projectId}&coverageState=PROCESSED`,
      headers,
    });
    expect(emptyFilter.json()).toMatchObject({ rows: [] });
    expect(synchronousCatchUps).toBe(0);

    const before = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_read_model_work_receipts')!.n;
    const unavailable = await app.inject({
      method: 'DELETE',
      url: '/api/v1/sources/source-not-yet-deletable',
      headers: { ...headers, origin: canonicalOrigin(TEST_PORT), 'x-sapilume-csrf': csrf },
      payload: { projectId, expectedSourceGeneration: 1, confirm: true },
    });
    expect(unavailable.statusCode).toBe(404);
    expect(unavailable.json()).toMatchObject({ error: { code: 'SOURCE_NOT_FOUND' } });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_read_model_work_receipts')!.n).toBe(before);
    await app.close();
  });
});

interface ModelContractServer {
  baseUrl: string;
  mode: 'valid' | 'error';
  requestCount: number;
  statement: string;
  cognitionType: 'UserPreference' | 'ProjectDecision' | 'WorldClaim' | 'ProcedureHypothesis';
  temporalValidity:
    | { readonly kind: 'STANDING' }
    | { readonly kind: 'EFFECTIVE_FROM'; readonly effectiveFromMs: number }
    | { readonly kind: 'EXPIRES_AT'; readonly expiresAtMs: number }
    | {
        readonly kind: 'EFFECTIVE_DURING';
        readonly effectiveFromMs: number;
        readonly expiresAtMs: number;
      };
  stop(): Promise<void>;
}

/** Local contract server for the profile smoke routes: synthetic input only. */
async function startModelContractServer(
  mode: 'valid' | 'error',
): Promise<ModelContractServer> {
  const state: ModelContractServer = {
    baseUrl: '',
    mode,
    requestCount: 0,
    statement: 'Synthetic smoke statement from the route contract server.',
    cognitionType: 'UserPreference',
    temporalValidity: { kind: 'STANDING' },
    stop: async () => {},
  };
  const server = createHttpServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      state.requestCount += 1;
      response.on('error', () => undefined);
      if (state.mode === 'error') {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'contract failure' } }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ role: string; content: string }>;
      };
      const payload = JSON.parse(
        body.messages.find((message) => message.role === 'user')?.content ?? '{}',
      ) as { spans: Array<{ spanId: string; sourceRevisionId: string }> };
      const firstSpan = payload.spans[0];
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'chatcmpl-contract',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  interpretations: [
                    {
                      statement: state.statement,
                      type: state.cognitionType,
                      targetSpanIds: [firstSpan?.spanId ?? 'missing'],
                      sourceRevisionIds: [firstSpan?.sourceRevisionId ?? 'missing'],
                      uncertainty: 'LOW',
                      scope: 'PROJECT',
                      allowedInfluence: ['RETRIEVAL'],
                      persistence: 'DURABLE',
                      temporalValidity: state.temporalValidity,
                      relation: null,
                    },
                  ],
                }),
              },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address() as AddressInfo;
  state.baseUrl = `http://127.0.0.1:${address.port}`;
  state.stop = () =>
    new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  return state;
}

describe('F1-05 cognition routes: browser command and Binding-authenticated internal surface', () => {
  let dir: string;
  let db: SqliteDatabase;
  let contract: ModelContractServer;

  const TEST_PORT = 23217;
  const DETECTED: CodexProbeResult = {
    cli: { version: '0.142.0', error: null },
    desktop: { version: null, error: null },
    ideExtensionDetected: false,
    ideExtensionError: null,
    codexInstallationId: 'codex-installation-1',
    codexInstallationIdError: null,
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-f105-server-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    contract = await startModelContractServer('valid');
  });

  afterEach(async () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    await contract.stop();
  });

  function seedEvidence(
    options: Awaited<ReturnType<typeof makeServerOptions>>,
    projectId: string,
    payload: string,
  ): { evidenceSpanId: string; sourceId: string } {
    db.run(
      `INSERT INTO lag_connector_turns
         (turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, agent_session_generation,
          project_id, project_resolution, capture_permission_generation,
          deletion_generation_observed, state, opened_at_ms)
       SELECT 'turn-cognition-1', agent_registration_id, 'codex-installation-1',
              'session-1', 'native-turn-1', 1, ?, 'EXACT', 1, 0, 'OPEN', 1
       FROM uc_agent_registrations`,
      projectId,
    );
    const registration = options.userControl.listAgentConnections()[0];
    const committed = options.sourceIngestion.captureAcceptedConversationEvent({
      turnId: 'turn-cognition-1',
      agentRegistrationId: registration?.agentRegistrationId ?? '',
      connectorInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      projectId,
      eventIdentityKey: 'event-cognition-1',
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
    });
    const source = db.get<{ source_id: string }>(
      'SELECT source_id FROM se_source_revisions WHERE source_revision_id = ?',
      committed.sourceRevisionId,
    );
    return {
      evidenceSpanId: committed.evidenceSpanId,
      sourceId: source?.source_id ?? '',
    };
  }

  function grantRouteModel(
    options: Awaited<ReturnType<typeof makeServerOptions>>,
    projectId: string,
  ): void {
    options.dataLifecycle.grantScopedUse({
      useKind: 'COGNITION_MODEL_PROCESSING',
      userId: options.userControl.getState().userId,
      projectId,
      processingLocation: 'LOCAL',
      providerId: 'profile-route-1',
      profileGeneration: 1,
    });
    cognitionModelEndpoint = `${contract.baseUrl}/v1/chat/completions`;
  }

  async function establishBinding(
    app: Awaited<ReturnType<typeof buildControlCenterServer>>,
    options: Awaited<ReturnType<typeof makeServerOptions>>,
  ): Promise<{ secret: string; agentRegistrationId: string }> {
    const handshake = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: {
        host: `127.0.0.1:${TEST_PORT}`,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'n1',
        sessionStartSource: 'startup',
      },
    });
    expect(handshake.json().outcome).toBe('CONNECTED');
    const registration = options.userControl.listAgentConnections()[0];
    const binding = options.userControl.getActiveLocalAgentBinding(
      registration?.agentRegistrationId ?? '',
    );
    const credentials = lastCredentialsStore;
    if (binding === null || credentials === null) {
      throw new Error('binding was not established');
    }
    const secret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, binding.keychainAccount);
    if (secret === null) {
      throw new Error('binding secret missing from the store');
    }
    return { secret, agentRegistrationId: binding.agentRegistrationId };
  }

  it('serves an honest FINAL receipt for a browser command over an exact EvidenceRef, and replays it', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const projectId = options.userControl.createProject('Alpha').projectId;
    grantRouteModel(options, projectId);
    const target = seedEvidence(options, projectId, '请记住：browser-route-marker。');

    const submit = await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers: {
        host: canonicalHost(TEST_PORT),
        origin: canonicalOrigin(TEST_PORT),
        'x-sapilume-web-session': sessionToken,
        'x-sapilume-csrf': csrf,
        'content-type': 'application/json',
      },
      payload: {
        operation: 'REMEMBER',
        commandText: '记住这个',
        projectId,
        evidenceRefs: [target.evidenceSpanId],
        exactQuote: null,
        idempotencyKey: 'browser-key-1',
      },
    });
    expect(submit.statusCode).toBe(200);
    expect(submit.json()).toMatchObject({
      outcome: 'FINAL',
      finalResult: 'SAVED',
      detailCode: null,
      userAction: null,
    });
    const operationId = submit.json().operationId as string;
    const cognitionId = submit.json().cognitionId as string;
    expect(cognitionId).toBeTruthy();

    const readHeaders = {
      host: canonicalHost(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
    };
    const cognitionDetail = await app.inject({
      method: 'GET',
      url: `/api/v1/cognitions/${encodeURIComponent(cognitionId)}?projectId=${encodeURIComponent(projectId)}`,
      headers: readHeaders,
    });
    expect(cognitionDetail.statusCode, cognitionDetail.body).toBe(200);
    expect(cognitionDetail.json()).toMatchObject({
      cognitionId,
      createdByOperationId: operationId,
      evidenceRefs: [
        {
          evidenceSpanId: target.evidenceSpanId,
          sourceId: target.sourceId,
          startUtf8Byte: 0,
          lineStart: 1,
        },
      ],
    });
    expect(cognitionDetail.json().evidenceRefs[0].quoteSha256).toMatch(/^sha256:[a-f0-9]{64}$/u);

    const operationDetail = await app.inject({
      method: 'GET',
      url: `/api/v1/cognition-operations/${encodeURIComponent(operationId)}?projectId=${encodeURIComponent(projectId)}`,
      headers: readHeaders,
    });
    expect(operationDetail.statusCode, operationDetail.body).toBe(200);
    expect(operationDetail.json()).toMatchObject({
      operationId,
      targetSpans: [
        {
          evidenceSpanId: target.evidenceSpanId,
          sourceId: target.sourceId,
        },
      ],
    });

    const sourceDetail = await app.inject({
      method: 'GET',
      url: `/api/v1/sources/${encodeURIComponent(target.sourceId)}?projectId=${encodeURIComponent(projectId)}&evidenceSpanId=${encodeURIComponent(target.evidenceSpanId)}`,
      headers: readHeaders,
    });
    expect(sourceDetail.statusCode, sourceDetail.body).toBe(200);
    expect(sourceDetail.json()).toMatchObject({
      sourceId: target.sourceId,
      spans: [{ evidenceSpanId: target.evidenceSpanId, startUtf8Byte: 0, lineStart: 1 }],
      focusedSpan: { evidenceSpanId: target.evidenceSpanId, startUtf8Byte: 0, lineStart: 1 },
    });
    const invalidFocus = await app.inject({
      method: 'GET',
      url: `/api/v1/sources/${encodeURIComponent(target.sourceId)}?projectId=${encodeURIComponent(projectId)}&evidenceSpanId=not-this-source`,
      headers: readHeaders,
    });
    expect(invalidFocus.statusCode).toBe(404);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers: {
        host: canonicalHost(TEST_PORT),
        origin: canonicalOrigin(TEST_PORT),
        'x-sapilume-web-session': sessionToken,
        'x-sapilume-csrf': csrf,
        'content-type': 'application/json',
      },
      payload: {
        operation: 'REMEMBER',
        commandText: '记住这个',
        projectId,
        evidenceRefs: [target.evidenceSpanId],
        exactQuote: null,
        idempotencyKey: 'browser-key-1',
      },
    });
    expect(replay.json()).toMatchObject({ outcome: 'FINAL', operationId, finalResult: 'SAVED' });
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_cognitions')?.n,
    ).toBe(1);
    expect(contract.requestCount).toBe(1);
    await app.close();
  });

  it('exposes a browser cognition receipt only to its session channel and Project', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const projectId = options.userControl.createProject('Alpha').projectId;
    const otherProjectId = options.userControl.createProject('Beta').projectId;
    grantRouteModel(options, projectId);
    const target = seedEvidence(options, projectId, '请记住：browser-status-marker。');
    const headers = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    const submitted = await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers,
      payload: {
        operation: 'REMEMBER',
        commandText: '记住这个',
        projectId,
        evidenceRefs: [target.evidenceSpanId],
        idempotencyKey: 'browser-status-key',
      },
    });
    const operationId = submitted.json().operationId as string;
    const cognitionId = submitted.json().cognitionId as string;

    const status = await app.inject({
      method: 'GET',
      url: `/api/v1/cognition-commands/${operationId}?projectId=${projectId}`,
      headers: { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ outcome: 'FINAL', operationId, finalResult: 'SAVED' });

    const otherProject = await app.inject({
      method: 'GET',
      url: `/api/v1/cognition-commands/${operationId}?projectId=${otherProjectId}`,
      headers: { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken },
    });
    expect(otherProject.statusCode).toBe(404);
    for (const url of [
      `/api/v1/cognitions/${encodeURIComponent(cognitionId)}?projectId=${encodeURIComponent(otherProjectId)}`,
      `/api/v1/cognition-operations/${encodeURIComponent(operationId)}?projectId=${encodeURIComponent(otherProjectId)}`,
      `/api/v1/sources/${encodeURIComponent(target.sourceId)}?projectId=${encodeURIComponent(otherProjectId)}`,
    ]) {
      const hidden = await app.inject({
        method: 'GET',
        url,
        headers: { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken },
      });
      expect(hidden.statusCode).toBe(404);
    }
    const noSession = await app.inject({
      method: 'GET',
      url: `/api/v1/cognition-commands/${operationId}?projectId=${projectId}`,
      headers: { host: canonicalHost(TEST_PORT) },
    });
    expect(noSession.statusCode).toBe(401);
    await app.close();
  });

  it('guards the browser cognition command with the web session and CSRF token', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken } = await bootstrapSession(app, TEST_PORT);

    const noSession = await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers: {
        host: canonicalHost(TEST_PORT),
        origin: canonicalOrigin(TEST_PORT),
        'content-type': 'application/json',
      },
      payload: { operation: 'REMEMBER', commandText: 'x', projectId: 'p', idempotencyKey: 'k' },
    });
    expect(noSession.statusCode).toBe(401);

    const forgedCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers: {
        host: canonicalHost(TEST_PORT),
        origin: canonicalOrigin(TEST_PORT),
        'x-sapilume-web-session': sessionToken,
        'x-sapilume-csrf': 'forged',
        'content-type': 'application/json',
      },
      payload: { operation: 'REMEMBER', commandText: 'x', projectId: 'p', idempotencyKey: 'k' },
    });
    expect(forgedCsrf.statusCode).toBe(403);
    await app.close();
  });

  it('runs browser correction, scope change and forget on the Cognition owner without touching SourceEvidence', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const projectId = options.userControl.createProject('Alpha').projectId;
    grantRouteModel(options, projectId);
    const target = seedEvidence(options, projectId, '请记住：browser-direct-marker。');
    const headers = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    const seeded = await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers,
      payload: {
        operation: 'REMEMBER',
        commandText: '记住这个',
        projectId,
        evidenceRefs: [target.evidenceSpanId],
        exactQuote: null,
        idempotencyKey: 'browser-direct-seed',
      },
    });
    const cognitionId = seeded.json().cognitionId as string;
    expect(cognitionId).toBeTruthy();

    const corrected = await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers,
      payload: {
        operation: 'CORRECT',
        commandText: '这是更正后的认知。',
        projectId,
        evidenceRefs: null,
        exactQuote: null,
        cognitionId,
        requestedScope: null,
        scopeAgentRegistrationId: null,
        idempotencyKey: 'browser-direct-correct',
      },
    });
    expect(corrected.json()).toMatchObject({ outcome: 'FINAL', finalResult: 'SAVED', cognitionId });

    const scopeChanged = await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers,
      payload: {
        operation: 'CHANGE_SCOPE',
        commandText: '将范围变更为全局。',
        projectId,
        evidenceRefs: null,
        exactQuote: null,
        cognitionId,
        requestedScope: 'USER_GLOBAL',
        scopeAgentRegistrationId: null,
        scopeConfirmation: true,
        idempotencyKey: 'browser-direct-scope',
      },
    });
    expect(scopeChanged.json()).toMatchObject({ outcome: 'FINAL', finalResult: 'SAVED', cognitionId });

    const forgotten = await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers,
      payload: {
        operation: 'FORGET',
        commandText: '撤回这条认知。',
        projectId,
        evidenceRefs: null,
        exactQuote: null,
        cognitionId,
        requestedScope: null,
        scopeAgentRegistrationId: null,
        idempotencyKey: 'browser-direct-forget',
      },
    });
    expect(forgotten.json()).toMatchObject({ outcome: 'FINAL', finalResult: 'SAVED', cognitionId });
    expect(
      db.get<{ lifecycle: string }>('SELECT lifecycle FROM cg_cognitions WHERE cognition_id = ?', cognitionId),
    ).toEqual({ lifecycle: 'WITHDRAWN' });
    expect(db.get<{ source_id: string }>('SELECT source_id FROM se_sources WHERE source_id = ?', target.sourceId)).toEqual({ source_id: target.sourceId });
    // Only the seed uses the model. Direct actions are Cognition CAS work.
    expect(contract.requestCount).toBe(1);
    await app.close();
  });

  it('previews and confirms source deletion with an immediate barrier and honest participant receipt', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const projectId = options.userControl.createProject('Delete preview').projectId;
    grantRouteModel(options, projectId);
    const target = seedEvidence(options, projectId, '请记住：source-delete-marker。');
    const writeHeaders = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    const remembered = await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers: writeHeaders,
      payload: {
        operation: 'REMEMBER',
        commandText: '记住这个',
        projectId,
        evidenceRefs: [target.evidenceSpanId],
        exactQuote: null,
        idempotencyKey: 'delete-preview-seed',
      },
    });
    const cognitionId = remembered.json().cognitionId as string;
    const preview = await app.inject({
      method: 'GET',
      url: `/api/v1/sources/${encodeURIComponent(target.sourceId)}/delete-preview?projectId=${encodeURIComponent(projectId)}`,
      headers: { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      sourceId: target.sourceId,
      projectId,
      sourceGeneration: 1,
      affectedCognitionCount: 1,
      successorCount: 0,
      retractionCount: 1,
      contextStopsImmediately: true,
      physicalCleanup: 'BACKGROUND',
    });

    const deletion = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sources/${encodeURIComponent(target.sourceId)}`,
      headers: writeHeaders,
      payload: {
        projectId,
        expectedSourceGeneration: preview.json().sourceGeneration,
        confirm: true,
      },
    });
    expect(deletion.statusCode).toBe(200);
    expect(deletion.json()).toMatchObject({
      sourceId: target.sourceId,
      operationId: expect.any(String),
      deletionGeneration: 1,
      status: 'completed',
      completed: true,
    });
    expect(db.get('SELECT source_id FROM se_sources WHERE source_id = ?', target.sourceId)).toBeUndefined();
    expect(
      db.get<{ lifecycle: string }>('SELECT lifecycle FROM cg_cognitions WHERE cognition_id = ?', cognitionId),
    ).toEqual({ lifecycle: 'WITHDRAWN' });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_cognition_fts')?.n).toBe(0);
    await app.close();
  });

  it('returns the committed deletion receipt when Activity Log support writes fail', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const projectId = options.userControl.createProject('Deletion support failure').projectId;
    const target = seedEvidence(options, projectId, 'activity-log-delete-marker');
    const headers = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    db.exec(`
      CREATE TRIGGER test_reject_source_delete_activity
      BEFORE INSERT ON app_activity_log
      WHEN NEW.kind = 'SOURCE_DELETE_REQUESTED'
      BEGIN
        SELECT RAISE(ABORT, 'test activity log failure');
      END;
    `);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sources/${encodeURIComponent(target.sourceId)}`,
      headers,
      payload: { projectId, expectedSourceGeneration: 1, confirm: true },
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toMatchObject({
      sourceId: target.sourceId,
      operationId: expect.any(String),
      deletionGeneration: 1,
      warningCode: 'ACTIVITY_LOG_WRITE_FAILED',
    });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')).toEqual({ n: 1 });
    expect(
      db.get<{ state: string }>(
        "SELECT state FROM app_needs_attention WHERE code = 'ACTIVITY_LOG_WRITE_FAILED' AND object_key = 'SOURCE_DELETE_REQUESTED'",
      ),
    ).toEqual({ state: 'open' });

    db.exec('DROP TRIGGER test_reject_source_delete_activity;');
    await app.close();
  });

  it('keeps the deletion receipt truthful when both support projections fail', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const projectId = options.userControl.createProject('Deletion dual support failure').projectId;
    const target = seedEvidence(options, projectId, 'dual-support-delete-marker');
    const headers = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    db.exec(`
      CREATE TRIGGER test_reject_source_delete_activity_again
      BEFORE INSERT ON app_activity_log
      WHEN NEW.kind = 'SOURCE_DELETE_REQUESTED'
      BEGIN
        SELECT RAISE(ABORT, 'test activity log failure');
      END;
      CREATE TRIGGER test_reject_source_delete_attention
      BEFORE INSERT ON app_needs_attention
      WHEN NEW.code = 'ACTIVITY_LOG_WRITE_FAILED'
      BEGIN
        SELECT RAISE(ABORT, 'test attention failure');
      END;
    `);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sources/${encodeURIComponent(target.sourceId)}`,
      headers,
      payload: { projectId, expectedSourceGeneration: 1, confirm: true },
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toMatchObject({
      sourceId: target.sourceId,
      operationId: expect.any(String),
      deletionGeneration: 1,
      warningCode: 'ACTIVITY_LOG_WRITE_FAILED',
    });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')).toEqual({ n: 1 });

    db.exec(`
      DROP TRIGGER test_reject_source_delete_attention;
      DROP TRIGGER test_reject_source_delete_activity_again;
    `);
    await app.close();
  });

  it('keeps a failed delete visible and retries the original operation without minting another tombstone', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const projectId = options.userControl.createProject('Retry failed deletion').projectId;
    grantRouteModel(options, projectId);
    const target = seedEvidence(options, projectId, '请记住：delete-retry-marker。');
    const headers = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers,
      payload: {
        operation: 'REMEMBER',
        commandText: '记住这个失败重试来源。',
        projectId,
        evidenceRefs: [target.evidenceSpanId],
        exactQuote: null,
        idempotencyKey: 'delete-retry-seed',
      },
    });
    db.exec(`
      CREATE TRIGGER test_reject_server_delete_successor
      BEFORE INSERT ON cg_revisions
      BEGIN
        SELECT RAISE(FAIL, 'test server source-change failure');
      END;
    `);
    const requested = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sources/${encodeURIComponent(target.sourceId)}`,
      headers,
      payload: { projectId, expectedSourceGeneration: 1, confirm: true },
    });
    expect(requested.statusCode).toBe(200);
    expect(requested.json()).toMatchObject({ status: 'pending', completed: false });
    const operationId = requested.json().operationId as string;

    const pendingStatus = await app.inject({
      method: 'GET',
      url: `/api/v1/sources/${encodeURIComponent(target.sourceId)}/delete-status?projectId=${encodeURIComponent(projectId)}`,
      headers: { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken },
    });
    expect(pendingStatus.json()).toMatchObject({ operationId, status: 'pending', completed: false });
    const hiddenDetail = await app.inject({
      method: 'GET',
      url: `/api/v1/sources/${encodeURIComponent(target.sourceId)}?projectId=${encodeURIComponent(projectId)}`,
      headers: { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken },
    });
    expect(hiddenDetail.statusCode).toBe(404);

    // The inline attempt was the first one. Exhaust the bounded retry policy
    // through the same MAINTENANCE claim path that production uses.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const [claim] = options.dataLifecycle.claimDue(Date.now() + 10_000, 20);
      expect(claim).toBeDefined();
      await expect(
        options.dataLifecycle.executeClaim(claim!, new AbortController().signal),
      ).rejects.toThrow('test server source-change failure');
      options.dataLifecycle.failClaim(claim!, { errorCode: 'Error' });
    }
    const failedStatus = await app.inject({
      method: 'GET',
      url: `/api/v1/sources/${encodeURIComponent(target.sourceId)}/delete-status?projectId=${encodeURIComponent(projectId)}`,
      headers: { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken },
    });
    expect(failedStatus.json()).toMatchObject({
      operationId,
      status: 'failed',
      completed: false,
      failure: { participantName: 'cognition', errorCode: 'Error', attempts: 3 },
    });

    db.exec('DROP TRIGGER test_reject_server_delete_successor;');
    const retried = await app.inject({
      method: 'POST',
      url: `/api/v1/source-deletions/${encodeURIComponent(operationId)}/retry`,
      headers,
      payload: { projectId, expectedDeletionGeneration: 1 },
    });
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toMatchObject({
      operationId,
      deletionGeneration: 1,
      status: 'completed',
      completed: true,
      failure: null,
    });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')).toEqual({ n: 1 });
    await app.close();
  });

  it('fails all cognition-space reads closed when an earlier deletion participant is blocked', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const projectId = options.userControl.createProject('Deletion read barrier').projectId;
    grantRouteModel(options, projectId);
    const target = seedEvidence(options, projectId, '请记住：deletion-read-barrier-marker。');
    const headers = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    const remembered = await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers,
      payload: {
        operation: 'REMEMBER',
        commandText: '记住删除屏障来源。',
        projectId,
        evidenceRefs: [target.evidenceSpanId],
        exactQuote: null,
        idempotencyKey: 'deletion-read-barrier-seed',
      },
    });
    const cognitionId = remembered.json().cognitionId as string;

    const readHeaders = { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken };
    expect((await app.inject({ method: 'GET', url: `/api/v1/sources?projectId=${projectId}`, headers: readHeaders })).json())
      .toMatchObject({ rows: [{ sourceId: target.sourceId }] });
    expect((await app.inject({ method: 'GET', url: `/api/v1/cognition-operations?projectId=${projectId}`, headers: readHeaders })).json())
      .toMatchObject({ rows: [{ resultRevisionId: expect.any(String) }] });
    expect((await app.inject({ method: 'GET', url: `/api/v1/cognitions?projectId=${projectId}`, headers: readHeaders })).json())
      .toMatchObject({ rows: [{ cognitionId }] });
    expect((await app.inject({
      method: 'GET',
      url: `/api/v1/cognition-hive/tiles?projectId=${projectId}&minTileQ=-10&maxTileQ=10&minTileR=-10&maxTileR=10`,
      headers: readHeaders,
    })).json()).toMatchObject({ cells: [{ cognitionId }] });

    // The lexical participant is first. Its failure leaves all three ReadModel
    // participants un-applied, which used to expose their stale projections.
    db.exec(`
      CREATE TRIGGER test_reject_lexical_delete
      BEFORE UPDATE OF claim_token ON dl_lifecycle_participant_results
      WHEN NEW.participant_name = 'cognition-lexical-index'
        AND OLD.claim_token IS NULL AND NEW.claim_token IS NOT NULL
      BEGIN
        SELECT RAISE(FAIL, 'test lexical lifecycle failure');
      END;
    `);
    await app.inject({
      method: 'DELETE',
      url: `/api/v1/sources/${encodeURIComponent(target.sourceId)}`,
      headers,
      payload: { projectId, expectedSourceGeneration: 1, confirm: true },
    });
    // The command's HTTP warning semantics are tested separately. This test
    // deliberately makes the first participant fail after the barrier commit.
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')?.n).toBe(1);

    expect((await app.inject({ method: 'GET', url: `/api/v1/sources?projectId=${projectId}`, headers: readHeaders })).json())
      .toMatchObject({ rows: [] });
    expect((await app.inject({ method: 'GET', url: `/api/v1/cognition-operations?projectId=${projectId}`, headers: readHeaders })).json())
      .toMatchObject({ rows: [] });
    expect((await app.inject({ method: 'GET', url: `/api/v1/cognitions?projectId=${projectId}`, headers: readHeaders })).json())
      .toMatchObject({ rows: [] });
    expect((await app.inject({
      method: 'GET',
      url: `/api/v1/cognition-hive/tiles?projectId=${projectId}&minTileQ=-10&maxTileQ=10&minTileR=-10&maxTileR=10`,
      headers: readHeaders,
    })).json()).toMatchObject({ cells: [] });

    db.exec('DROP TRIGGER test_reject_lexical_delete;');
    await app.close();
  });

  it('keeps never-evaluated Cognitions separate from persisted historical exclusions', async () => {
    const options = await makeServerOptions(
      db,
      DETECTED,
      PLUGIN_NOT_INSTALLED,
      'production',
    );
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const projectId = options.userControl.createProject('Real Context explanation').projectId;
    const otherProjectId = options.userControl.createProject('Foreign explanation').projectId;
    grantRouteModel(options, projectId);
    const target = seedEvidence(options, projectId, 'explainexpiredmarker source evidence');
    const headers = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    const submitCurrentContract = async (idempotencyKey: string) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/cognition-commands',
        headers,
        payload: {
          operation: 'REMEMBER',
          commandText: `remember ${idempotencyKey}`,
          projectId,
          evidenceRefs: [target.evidenceSpanId],
          idempotencyKey,
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      const receipt = response.json() as {
        cognitionId: string;
        operationId: string;
        outcome: string;
        finalResult: string;
        detailCode?: string | null;
      };
      if (receipt.outcome !== 'FINAL' || receipt.finalResult !== 'SAVED') {
        throw new Error(`unexpected cognition receipt: ${JSON.stringify(receipt)}`);
      }
      return receipt;
    };
    const drainLexicalProjection = async () => {
      for (const claim of options.testing.lexicalIndex.claimDue(Date.now() + 10_000, 20)) {
        await options.testing.lexicalIndex.executeClaim(claim, new AbortController().signal);
      }
    };

    contract.statement = 'explainexpiredmarker expires before this Context build';
    contract.cognitionType = 'UserPreference';
    contract.temporalValidity = { kind: 'EXPIRES_AT', expiresAtMs: Date.now() - 1 };
    const expired = await submitCurrentContract('real-context-expired');
    await drainLexicalProjection();

    contract.statement = 'explainneverevaluatedmarker bounded candidate outside this task';
    contract.cognitionType = 'ProjectDecision';
    contract.temporalValidity = { kind: 'STANDING' };
    const neverEvaluated = await submitCurrentContract('real-context-never-evaluated');
    await drainLexicalProjection();
    expect(options.testing.lexicalIndex.projectionStatus().isCurrent).toBe(true);
    const registration = options.userControl.listAgentConnections()[0];
    if (registration === undefined) throw new Error('production Context fixture has no Agent');
    const prepared = await options.testing.context.prepare({
      runId: 'run-real-context-explanation',
      userId: options.userControl.getState().userId,
      projectId,
      agentRegistrationId: registration.agentRegistrationId,
      connectorInstallationId: 'codex-installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-real-context-explanation',
      nativeTurnId: 'turn-real-context-explanation',
      currentCwd: null,
      taskText: 'explainexpiredmarker',
      deadlineMs: performance.now() + 5_000,
      contextPermissionGeneration: 1,
      deletionGenerationObserved: 0,
    });
    options.testing.context.commit(prepared, () => undefined);
    expect(prepared.decisions).toContainEqual(expect.objectContaining({
      cognitionId: expired.cognitionId,
      outcome: 'EXCLUDED',
      reasonCodes: ['EXCLUDED_TEMPORALLY_EXPIRED'],
    }));
    expect(prepared.decisions.map((decision) => decision.cognitionId)).not.toContain(
      neverEvaluated.cognitionId,
    );

    const readHeaders = {
      host: canonicalHost(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
    };
    const detailOf = async (cognitionId: string, requestedProjectId = projectId) => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/v1/cognitions/${encodeURIComponent(cognitionId)}?projectId=${encodeURIComponent(requestedProjectId)}`,
        headers: readHeaders,
      });
      return response;
    };
    const expiredDetail = await detailOf(expired.cognitionId);
    expect(expiredDetail.statusCode, expiredDetail.body).toBe(200);
    expect(expiredDetail.json()).toMatchObject({ contextPackId: prepared.packId });
    const expiredExplanation = await app.inject({
      method: 'GET',
      url: `/api/v1/context-packs/${encodeURIComponent(prepared.packId)}/explanation?projectId=${encodeURIComponent(projectId)}&cognitionId=${encodeURIComponent(expired.cognitionId)}`,
      headers: readHeaders,
    });
    expect(expiredExplanation.statusCode, expiredExplanation.body).toBe(200);
    expect(expiredExplanation.json()).toMatchObject({
      packId: prepared.packId,
      packIdentity: prepared.packIdentity,
      runId: prepared.runId,
      nativeTurnId: prepared.request.nativeTurnId,
      evaluatedAtMs: prepared.evaluatedAtMs,
      status: 'FROZEN',
      decisions: [{
        cognitionId: expired.cognitionId,
        outcome: 'EXCLUDED',
        reasonCodes: ['EXCLUDED_TEMPORALLY_EXPIRED'],
      }],
    });

    const neverEvaluatedDetail = await detailOf(neverEvaluated.cognitionId);
    expect(neverEvaluatedDetail.statusCode, neverEvaluatedDetail.body).toBe(200);
    expect(neverEvaluatedDetail.json()).toMatchObject({ contextPackId: null });
    expect(options.testing.context.explain({
      packId: prepared.packId,
      projectId,
      cognitionId: neverEvaluated.cognitionId,
    })).toMatchObject({
      status: 'HISTORICAL_DECISION_UNAVAILABLE',
      decisions: [],
    });
    expect((await detailOf(expired.cognitionId, otherProjectId)).statusCode).toBe(404);
    await app.close();
  });

  it('exposes full Context explanations only through the local session and matching Project', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const projectId = options.userControl.createProject('Context explanation').projectId;
    const otherProjectId = options.userControl.createProject('Other Context project').projectId;
    options.context = {
      latestPackForCognition: () => 'pack-context-1',
      explain: ({ packId, projectId: requestedProjectId, cognitionId }) =>
        packId === 'pack-context-1' && requestedProjectId === projectId
          ? {
              packId,
              packIdentity: 'identity-context-1',
              runId: 'run-context-1',
              nativeTurnId: 'turn-context-1',
              projectId,
              agentRegistrationId: 'agent-1',
              evaluatedAtMs: 1_700_000_000_000,
              status: 'FROZEN' as const,
              truncated: false,
              decisions: [{
                cognitionId: cognitionId ?? 'cognition-1',
                revisionId: 'revision-1',
                outcome: 'INCLUDED' as const,
                reasonCodes: ['INCLUDED_SCOPE_MATCH' as const, 'INCLUDED_TASK_RELEVANT' as const],
                item: {
                  cognitionId: cognitionId ?? 'cognition-1',
                  revisionId: 'revision-1',
                  statement: 'Use the blue deployment policy.',
                  type: 'ProjectDecision' as const,
                  effectiveScope: 'PROJECT',
                  allowedInfluence: ['RETRIEVAL' as const],
                  sourceIds: ['source-1'],
                  inclusionCodes: ['INCLUDED_SCOPE_MATCH' as const],
                },
              }],
            }
          : null,
    };
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const unauthenticated = await app.inject({
      method: 'GET',
      url: `/api/v1/context-packs/pack-context-1/explanation?projectId=${projectId}`,
      headers: { host: canonicalHost(TEST_PORT) },
    });
    expect(unauthenticated.statusCode).toBe(401);
    const { sessionToken } = await bootstrapSession(app, TEST_PORT);
    const headers = { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken };
    const delivered = await app.inject({
      method: 'GET',
      url: `/api/v1/context-packs/pack-context-1/explanation?projectId=${projectId}&cognitionId=cognition-1`,
      headers,
    });
    expect(delivered.statusCode).toBe(200);
    expect(delivered.json()).toMatchObject({
      packId: 'pack-context-1',
      decisions: [{
        cognitionId: 'cognition-1',
        cognitiveRevisionId: 'revision-1',
        reasonCodes: ['INCLUDED_SCOPE_MATCH', 'INCLUDED_TASK_RELEVANT'],
      }],
    });
    const foreign = await app.inject({
      method: 'GET',
      url: `/api/v1/context-packs/pack-context-1/explanation?projectId=${otherProjectId}`,
      headers,
    });
    expect(foreign.statusCode).toBe(404);
    await app.close();
  });

  it('routes RunStop through AgentRuntime without conflating it with revoke or delete', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    const projectId = options.userControl.createProject('Run stop').projectId;
    const target = seedEvidence(options, projectId, '请记住：run-stop-marker。');
    const registration = options.userControl.listAgentConnections()[0];
    if (registration === undefined) throw new Error('server fixture has no registered Agent');
    const delivery = await options.agentRuntime.beginTurnAndDeliverContext(
      {
        turnId: 'turn-cognition-1',
        userId: options.userControl.getState().userId,
        agentRegistrationId: registration.agentRegistrationId,
        connectorInstallationId: 'codex-installation-1',
        agentSessionGeneration: 1,
        projectId,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        taskText: 'synthetic run stop route fixture',
        currentCwd: null,
      },
      () => true,
    );
    const headers = {
      host: canonicalHost(TEST_PORT),
      origin: canonicalOrigin(TEST_PORT),
      'x-sapilume-web-session': sessionToken,
      'x-sapilume-csrf': csrf,
      'content-type': 'application/json',
    };
    const before = await app.inject({
      method: 'GET',
      url: `/api/v1/agent-runs?projectId=${encodeURIComponent(projectId)}`,
      headers: { host: canonicalHost(TEST_PORT), 'x-sapilume-web-session': sessionToken },
    });
    expect(before.json()).toMatchObject({
      projectId,
      runs: [{ runId: delivery.record.runId, runStopResult: null }],
    });

    const stopped = await app.inject({
      method: 'POST',
      url: `/api/v1/agent-runs/${encodeURIComponent(delivery.record.runId)}/stop`,
      headers,
      payload: { projectId },
    });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json()).toMatchObject({
      runId: delivery.record.runId,
      outcome: 'UNSUPPORTED_BY_CONNECTOR',
      detail: expect.stringContaining('cannot interrupt'),
    });
    expect(
      db.get<{ run_stop_result: string | null }>(
        'SELECT run_stop_result FROM ar_run_coordination_records WHERE run_id = ?',
        delivery.record.runId,
      ),
    ).toEqual({ run_stop_result: 'UNSUPPORTED_BY_CONNECTOR' });
    expect(db.get<{ source_id: string }>('SELECT source_id FROM se_sources WHERE source_id = ?', target.sourceId)).toEqual({ source_id: target.sourceId });

    const foreignProject = options.userControl.createProject('Run stop foreign').projectId;
    const foreign = await app.inject({
      method: 'POST',
      url: `/api/v1/agent-runs/${encodeURIComponent(delivery.record.runId)}/stop`,
      headers,
      payload: { projectId: foreignProject },
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({ error: { code: 'AGENT_RUNTIME_RUN_UNKNOWN' } });
    await app.close();
  });

  it('rejects a browser command for an unknown project', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/cognition-commands',
      headers: {
        host: canonicalHost(TEST_PORT),
        origin: canonicalOrigin(TEST_PORT),
        'x-sapilume-web-session': sessionToken,
        'x-sapilume-csrf': csrf,
        'content-type': 'application/json',
      },
      payload: {
        operation: 'REMEMBER',
        commandText: '记住这个',
        projectId: 'project-invented',
        idempotencyKey: 'browser-key-unknown-project',
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('COGNITION_COMMAND_INVALID');
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_explicit_commands')?.n).toBe(0);
    await app.close();
  });

  it('accepts a Binding-authenticated cognition command and reports its status', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { secret, agentRegistrationId } = await establishBinding(app, options);
    const projectId = options.userControl.createProject('Alpha').projectId;
    options.userControl.setAgentDefaultProject(agentRegistrationId, projectId);
    grantRouteModel(options, projectId);
    const target = seedEvidence(options, projectId, '请记住：internal-route-marker。');

    const command = await app.inject({
      method: 'POST',
      url: '/internal/v1/cognition/command',
      headers: {
        host: `127.0.0.1:${TEST_PORT}`,
        'x-sapilume-agent-binding': secret,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        operation: 'DISTILL',
        commandText: '提炼这段',
        evidenceRefs: [target.evidenceSpanId],
        exactQuote: null,
        projectHint: { cwd: '/Users/test/work/alpha' },
        idempotencyKey: 'mcp-key-1',
        bridgeRequestId: 'bridge-1',
      },
    });
    expect(command.statusCode).toBe(200);
    expect(command.json()).toMatchObject({ outcome: 'FINAL', finalResult: 'SAVED' });
    const operationId = command.json().operationId as string;

    const status = await app.inject({
      method: 'POST',
      url: '/internal/v1/cognition/status',
      headers: {
        host: `127.0.0.1:${TEST_PORT}`,
        'x-sapilume-agent-binding': secret,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        operationId,
      },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({
      outcome: 'FINAL',
      finalResult: 'SAVED',
      operationId,
    });

    const scopeChange = await app.inject({
      method: 'POST',
      url: '/internal/v1/cognition/command',
      headers: {
        host: `127.0.0.1:${TEST_PORT}`,
        'x-sapilume-agent-binding': secret,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        operation: 'CHANGE_SCOPE',
        commandText: 'Allow this cognition across projects.',
        evidenceRefs: null,
        exactQuote: null,
        cognitionId: command.json().cognitionId,
        requestedScope: 'USER_GLOBAL',
        scopeAgentRegistrationId: null,
        projectHint: { cwd: '/Users/test/work/alpha' },
        idempotencyKey: 'mcp-key-scope',
        bridgeRequestId: 'bridge-scope',
      },
    });
    expect(scopeChange.statusCode).toBe(200);
    // Binding authenticates the caller, but does not attest a person's explicit
    // consent to broaden a cognition to every project. The internal protocol has
    // no browser-dialog authorization basis, so this is terminal and non-mutating.
    expect(scopeChange.json()).toMatchObject({ outcome: 'FINAL', finalResult: 'NEEDS_SCOPE' });
    await app.close();
  });

  it('rejects the bootstrap credential and browser session headers on the cognition content route', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    await establishBinding(app, options);
    const { sessionToken } = await bootstrapSession(app, TEST_PORT);
    const payload = {
      agentType: 'codex',
      codexInstallationId: 'codex-installation-1',
      operation: 'REMEMBER',
      commandText: '记住这段',
      evidenceRefs: null,
      exactQuote: 'x',
      projectHint: null,
      idempotencyKey: 'mcp-key-auth',
      bridgeRequestId: 'bridge-auth',
    };

    // The bootstrap credential is not a Binding credential: fail closed.
    const bootstrapAuth = await app.inject({
      method: 'POST',
      url: '/internal/v1/cognition/command',
      headers: {
        host: `127.0.0.1:${TEST_PORT}`,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-agent-binding': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload,
    });
    expect(bootstrapAuth.statusCode).toBe(401);
    expect(bootstrapAuth.json().error.code).toBe('AGENT_BINDING_INVALID');

    // A browser session header is equally not a Binding credential.
    const browserAuth = await app.inject({
      method: 'POST',
      url: '/internal/v1/cognition/command',
      headers: {
        host: `127.0.0.1:${TEST_PORT}`,
        'x-sapilume-web-session': sessionToken,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload,
    });
    expect(browserAuth.statusCode).toBe(401);

    const forged = await app.inject({
      method: 'POST',
      url: '/internal/v1/cognition/status',
      headers: {
        host: `127.0.0.1:${TEST_PORT}`,
        'x-sapilume-agent-binding': 'forged',
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        operationId: 'operation-1',
      },
    });
    expect(forged.statusCode).toBe(401);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_explicit_commands')?.n).toBe(0);
    await app.close();
  });

  it('rejects a malformed direct Connector command before it can write', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { secret } = await establishBinding(app, options);

    const response = await app.inject({
      method: 'POST',
      url: '/internal/v1/cognition/command',
      headers: {
        host: `127.0.0.1:${TEST_PORT}`,
        'x-sapilume-agent-binding': secret,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        operation: 'CORRECT',
        commandText: '改掉这个',
        evidenceRefs: null,
        exactQuote: 'x',
        projectHint: null,
        idempotencyKey: 'mcp-key-correct',
        bridgeRequestId: 'bridge-correct',
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'CONNECTOR_REQUEST_INVALID' } });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_explicit_commands')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_lifecycle_operations')?.n).toBe(0);
    await app.close();
  });

  it('answers AGENT_DISABLED and OPERATION_UNKNOWN on the cognition surface', async () => {
    const options = await makeServerOptions(db, DETECTED);
    const app = buildControlCenterServer({ ...options, port: TEST_PORT });
    const { secret, agentRegistrationId } = await establishBinding(app, options);

    const unknown = await app.inject({
      method: 'POST',
      url: '/internal/v1/cognition/status',
      headers: {
        host: `127.0.0.1:${TEST_PORT}`,
        'x-sapilume-agent-binding': secret,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        operationId: 'operation-invented',
      },
    });
    expect(unknown.json()).toMatchObject({ outcome: 'OPERATION_UNKNOWN' });

    const { sessionToken, csrf } = await bootstrapSession(app, TEST_PORT);
    await app.inject({
      method: 'POST',
      url: '/api/v1/user-control/agents/preference',
      headers: {
        host: canonicalHost(TEST_PORT),
        origin: canonicalOrigin(TEST_PORT),
        'x-sapilume-web-session': sessionToken,
        'x-sapilume-csrf': csrf,
        'content-type': 'application/json',
      },
      payload: { agentRegistrationId, preference: 'disabled' },
    });

    const disabled = await app.inject({
      method: 'POST',
      url: '/internal/v1/cognition/command',
      headers: {
        host: `127.0.0.1:${TEST_PORT}`,
        'x-sapilume-agent-binding': secret,
        'x-sapilume-contract-version': CONTRACT_VERSION_HEADER,
        'content-type': 'application/json',
      },
      payload: {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        operation: 'REMEMBER',
        commandText: '记住这段',
        evidenceRefs: null,
        exactQuote: 'x',
        projectHint: null,
        idempotencyKey: 'mcp-key-disabled',
        bridgeRequestId: 'bridge-disabled',
      },
    });
    expect(disabled.json()).toMatchObject({ outcome: 'AGENT_DISABLED' });
    await app.close();
  });
});
