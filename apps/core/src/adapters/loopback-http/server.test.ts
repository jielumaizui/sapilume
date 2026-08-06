import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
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
import { ActivityLog } from '../../support/activity-log.js';
import { DiagnosticsReadModel } from '../../support/diagnostics-read-model.js';
import { NeedsAttention } from '../../support/needs-attention.js';
import { SqliteAgentSessionRepository } from '../sqlite/agent-session-repository.js';
import { SqliteConnectorInboxRepository } from '../sqlite/connector-inbox-repository.js';
import { SqliteConnectorTurnRepository } from '../sqlite/connector-turn-repository.js';
import { SqliteSourceEvidenceRepository } from '../sqlite/source-evidence-repository.js';
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import { EmptyContextPort } from '../../modules/agent-runtime/agent-runtime-contract.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { SourceIngestion } from '../../application/source-ingestion.js';
import { ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';
import { InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import { RequestQuiescenceGate } from '../../support/request-quiescence.js';
import {
  buildControlCenterServer,
  NonLoopbackBindRejected,
  type ControlCenterServerOptions,
} from './server.js';

const TEST_BOOTSTRAP_CREDENTIAL = 'test-installation-bootstrap-credential';
const TEST_CONNECTOR_CREDENTIAL = 'test-connector-bootstrap-credential';
const CONTRACT_VERSION_HEADER = String(CONNECTOR_CONTRACT_VERSION);
const TEST_CANONICAL_HOSTNAME = 'sapilume-test.localhost';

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
): Promise<Omit<ControlCenterServerOptions, 'port'>> {
  runMigrations(db, defaultMigrationsDir);
  const userControl = new UserControl(new SqliteUserControlRepository(db));
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
  const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db), dataLifecycle);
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
      lastCredentialsStore = new InMemorySecureCredentialStore();
      return lastCredentialsStore;
    })(),
    bindingCredentialAccount: () => 'binding-test-codex',
    dataUsesProvider: () => dataLifecycle.getPermissions(),
    inbox: new SqliteConnectorInboxRepository(db),
    turns: new ConnectorTurns(new SqliteConnectorTurnRepository(db)),
    sourceEvidence,
    sourceIngestion: new SourceIngestion(sourceEvidence),
    dataLifecycle,
    limits: { inboxMaxPendingEvents: 1000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
    agentRuntime: new AgentRuntime(new SqliteAgentRuntimeRepository(db), new EmptyContextPort(), 1500),
    database: db,
  });
  await agentGateway.syncCatalog({ initialDeploymentSync: true });
  return {
    host: '127.0.0.1',
    runtimeId: 'runtime-test-1',
    sessions: new SqliteWebSessionRepository(db, 60_000),
    userControl,
    dataLifecycle,
    agentGateway,
    uiDir: join(mkdtempSync(join(tmpdir(), 'sapilume-ui-')), 'missing-ui'),
    canonicalHostname: TEST_CANONICAL_HOSTNAME,
    sessionBootstrap: new WebSessionBootstrap(TEST_BOOTSTRAP_CREDENTIAL, 30_000),
    connectorBootstrapCredential: TEST_CONNECTOR_CREDENTIAL,
    needsAttention: new NeedsAttention(db),
    activityLog: new ActivityLog(db),
    diagnosticsReadModel: new DiagnosticsReadModel(db, new ActivityLog(db)),
    backupRestore: {
      create: () => Promise.reject(new Error('backupRestore not wired in this test')),
      restore: () => Promise.reject(new Error('backupRestore not wired in this test')),
    },
    sessionEndWatcher: {
      register: () =>
        Promise.resolve({ contractVersion: CONNECTOR_CONTRACT_VERSION, outcome: 'WATCHING' }),
      cancel: () => Promise.resolve(),
    },
    transaction: <T>(operation: () => T): T => db.transaction(operation),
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
      { useKind: 'NEW_CONVERSATION_CAPTURE', state: 'revoked', generation: 1 },
      { useKind: 'CONTEXT_DELIVERY', state: 'revoked', generation: 1 },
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
        'x-sapilume-contract-version': '999',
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

  it('enforces the contract version on both handshake routes', async () => {
    const app = buildControlCenterServer({ ...(await makeServerOptions(db)), port: 23117 });
    const host = { host: '127.0.0.1:23117' };

    const bootstrap = await app.inject({
      method: 'POST',
      url: '/internal/v1/bootstrap/handshake',
      headers: {
        ...host,
        'x-sapilume-connector-bootstrap': TEST_CONNECTOR_CREDENTIAL,
        'x-sapilume-contract-version': '999',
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
        'x-sapilume-contract-version': '999',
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
