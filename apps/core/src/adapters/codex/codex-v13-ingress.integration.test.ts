import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../sqlite/database.js';
import { runMigrations } from '../sqlite/migrations.js';
import { SqliteDataLifecycleRepository } from '../sqlite/data-lifecycle-repository.js';
import { SqliteSourceEvidenceRepository } from '../sqlite/source-evidence-repository.js';
import { SqliteUserControlRepository } from '../sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import { InMemoryAgentSessionStore } from '../../gateway/local-agent-gateway/agent-session-store.js';
import { ConnectorInboxDrainer } from '../../gateway/local-agent-gateway/connector-inbox-drainer.js';
import { CodexV13Ingress } from './codex-v13-ingress.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

function harness(maxPendingEvents = 10) {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-connector-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  const userControl = new UserControl(new SqliteUserControlRepository(database));
  const userId = userControl.getState().userId;
  const registration = userControl.registerAgent(CODEX_AGENT_TYPE, 'enabled');
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, new ReadModelStore(database)));
  const sourceEvidence = new SourceEvidence(
    new SqliteSourceEvidenceRepository(database, new ReadModelStore(database)),
    dataLifecycle,
  );
  const sessions = new InMemoryAgentSessionStore();
  sessions.openNext(
    registration.agentRegistrationId,
    'installation-1',
    'session-observation-1',
    'native-session-1',
  );
  const binding = {
    authenticateBinding: () => ({
      bindingId: 'binding-1',
      agentRegistrationId: registration.agentRegistrationId,
      agentInstallationId: 'installation-1',
      keychainAccount: 'isolated-account',
      secretHash: 'isolated-hash',
      observedPluginDefinitionDigest: null,
      status: 'active' as const,
    }),
    ensureOpenSession: (
      _agentRegistrationId: string,
      _connectorInstallationId: string,
      _nativeSessionId: string,
    ) => sessions.findOpen(registration.agentRegistrationId)!,
  };
  const ingress = new CodexV13Ingress({
    userControl,
    sessions,
    dataLifecycle,
    sourceEvidence,
    binding,
    limits: { inboxMaxPendingEvents: maxPendingEvents, inboxMaxPendingPayloadBytes: 10_000 },
  });
  const drainer = new ConnectorInboxDrainer({
    sourceEvidence,
    userId: () => userId,
    claimLeaseMs: 30_000,
    dataLifecycle,
    conversationCommitHook: undefined,
  });
  return {
    database,
    dataLifecycle,
    drainer,
    ingress,
    registration,
    sourceEvidence,
    userId,
  };
}

function event(input: {
  nativeTurnId: string;
  eventKind?: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
  payload: string;
  bridgeRequestId: string;
}) {
  const eventKind = input.eventKind ?? 'USER_PROMPT_SUBMITTED';
  return {
    schemaVersion: 1 as const,
    connectorType: 'codex' as const,
    codexInstallationId: 'installation-1',
    nativeSessionId: 'native-session-1',
    nativeTurnId: input.nativeTurnId,
    eventKind,
    bridgeRequestId: input.bridgeRequestId,
    cwdHint: '/synthetic/relevance-only',
    stopHookActive: eventKind === 'ASSISTANT_STOP_OBSERVED' ? true : null,
    payload: input.payload,
    occurredAtMs: 1,
    capturedAtMs: 2,
  };
}

describe('global Connector v13 owner composition', () => {
  it('keeps replay idempotent across revoke while draining accepted user and Stop events in order', async () => {
    const { database, dataLifecycle, drainer, ingress, registration, sourceEvidence, userId } = harness();
    const captureGrant = dataLifecycle.grantUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId,
      scope: exactDataUseScope({ agent: registration.agentRegistrationId }),
    });
    const preflight = {
      agentType: 'codex' as const,
      codexInstallationId: 'installation-1',
      nativeSessionId: 'native-session-1',
      eventKind: 'USER_PROMPT_SUBMITTED' as const,
      nativeTurnId: 'turn-1',
      cwdHint: '/synthetic/relevance-only',
    };
    await expect(ingress.handleExchangePreflight(preflight, 'isolated-secret')).resolves.toMatchObject({
      outcome: 'ELIGIBLE',
      captureEligible: true,
    });

    const prompt = event({
      nativeTurnId: 'turn-1',
      bridgeRequestId: 'request-prompt',
      payload: 'remember the canonical owner',
    });
    const accepted = await ingress.handleExchangeEvent(prompt, 'isolated-secret');
    expect(accepted).toMatchObject({ outcome: 'ACCEPTED', inboxId: expect.any(String) });
    dataLifecycle.revokeGrant(captureGrant.permissionId);

    await expect(ingress.handleExchangePreflight(preflight, 'isolated-secret')).resolves.toMatchObject({
      outcome: 'ELIGIBLE',
      captureEligible: true,
      captureGeneration: captureGrant.generation,
    });
    await expect(ingress.handleExchangeEvent(
      { ...prompt, bridgeRequestId: 'request-replay' },
      'isolated-secret',
    )).resolves.toMatchObject({
      outcome: 'NO_CHANGE_IDEMPOTENT',
      inboxId: accepted.inboxId,
    });
    await expect(ingress.handleExchangeEvent(
      { ...prompt, bridgeRequestId: 'request-conflict', payload: 'different payload' },
      'isolated-secret',
    )).resolves.toMatchObject({ outcome: 'SOURCE_EVENT_CONFLICT', inboxId: null });
    await expect(ingress.handleExchangeEvent(event({
      nativeTurnId: 'turn-after-revoke',
      bridgeRequestId: 'request-denied',
      payload: 'new content after revoke',
    }), 'isolated-secret')).resolves.toMatchObject({ outcome: 'DATA_USE_DENIED', inboxId: null });

    const stop = await ingress.handleExchangeEvent(event({
      nativeTurnId: 'turn-1',
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      bridgeRequestId: 'request-stop',
      payload: 'the canonical owner was preserved',
    }), 'isolated-secret');
    expect(stop).toMatchObject({ outcome: 'ACCEPTED', inboxId: expect.any(String), stopCycle: 1 });
    expect(drainer.drainInboxEvent(stop.inboxId!)).toBe('deferred-order');
    expect(drainer.drainInboxEvent(accepted.inboxId!)).toBe('committed');
    expect(drainer.drainInboxEvent(stop.inboxId!)).toBe('committed');

    expect(database.get<{ count: number }>(
      `SELECT count(*) AS count FROM se_source_revisions`,
    )?.count).toBe(2);
    expect(database.get<{ count: number }>(
      `SELECT count(*) AS count FROM se_connector_turns`,
    )?.count).toBe(2);
    expect(database.get<{ count: number }>(
      `SELECT count(*) AS count
       FROM se_source_organizations AS organization
       JOIN se_sources AS source USING (source_id)
       WHERE source.source_kind = 'AGENT_CONVERSATION'
         AND organization.organization_revision = 1`,
    )?.count).toBe(1);
    expect(sourceEvidence.connectorCapture.inbox(accepted.inboxId!)).toMatchObject({
      status: 'committed',
      payload: null,
    });
  });

  it('applies SourceEvidence backpressure without creating a second durable owner', async () => {
    const { dataLifecycle, ingress, registration, userId } = harness(1);
    dataLifecycle.grantUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId,
      scope: exactDataUseScope({ agent: registration.agentRegistrationId }),
    });
    await expect(ingress.handleExchangeEvent(event({
      nativeTurnId: 'turn-1',
      bridgeRequestId: 'request-1',
      payload: 'first',
    }), 'isolated-secret')).resolves.toMatchObject({ outcome: 'ACCEPTED' });
    await expect(ingress.handleExchangeEvent(event({
      nativeTurnId: 'turn-2',
      bridgeRequestId: 'request-2',
      payload: 'second',
    }), 'isolated-secret')).resolves.toMatchObject({
      outcome: 'CAPTURE_BACKPRESSURE',
      inboxId: null,
    });
  });
});
