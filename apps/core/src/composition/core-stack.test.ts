import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/connector-contract';
import type { CodexPluginStatus, CodexProbeResult } from '../gateway/local-agent-gateway/local-agent-gateway.js';
import { buildCoreStack, type CoreStack } from './core-stack.js';
import { defaultMigrationsDir } from './paths.js';

const DETECTED: CodexProbeResult = {
  cli: { version: '0.142.0', error: null },
  desktop: { version: null, error: null },
  ideExtensionDetected: false,
  ideExtensionError: null,
  codexInstallationId: 'codex-installation-1',
  codexInstallationIdError: null,
};

const PLUGIN_INSTALLED: CodexPluginStatus = {
  marketplaceRegistered: true,
  marketplaceSource: '/marketplace',
  pluginRegistered: true,
  cachePresent: true,
  pluginInstalled: true,
  pluginEnabled: true,
  installedVersion: '0.1.0',
  mcpServerConfigured: true,
  definitionDigest: 'sha256:test-plugin-definition',
  error: null,
};

describe('buildCoreStack: one rebuild function for every DB-bound owner', () => {
  let dir: string;
  let db: SqliteDatabase;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-core-stack-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function buildStack(database: SqliteDatabase = db): CoreStack {
    return buildCoreStack({
      database,
      installationId: 'installation-test',
      requestedDataDir: dir,
      credentials: new InMemorySecureCredentialStore(),
    });
  }

  function seedTurnAndAccept(): string {
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-1', 'Project', 1, 1)`,
    );
    db.run(
      `INSERT INTO uc_agent_registrations
         (agent_registration_id, agent_type, agent_instance_key, created_at_ms, updated_at_ms)
       VALUES ('registration-1', 'codex', 'primary', 1, 1)`,
    );
    db.run(
      `INSERT INTO lag_connector_turns
         (turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, agent_session_generation,
          project_id, project_resolution, capture_permission_generation,
          deletion_generation_observed, state, opened_at_ms)
       VALUES ('turn-1', 'registration-1', 'installation-1',
               'session-1', 'native-turn-1', 1, 'project-1', 'EXACT', 2, 0, 'OPEN', 1)`,
    );
    const stack = buildStack();
    const accepted = stack.connectorInbox.insertAccepted({
      identityKey: [
        'codex', 'installation-1', 'session-1', 'native-turn-1', 'USER_PROMPT_SUBMITTED',
      ].join('\u0000'),
      turnId: 'turn-1',
      agentRegistrationId: 'registration-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      projectId: 'project-1',
      projectResolution: 'EXACT',
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      stopCycle: null,
      stopHookActive: null,
      bridgeRequestId: 'bridge-1',
      payloadSha256: `sha256:${createHash('sha256').update('pending capture body', 'utf8').digest('hex')}`,
      payload: 'pending capture body',
      permissionGeneration: 2,
      deletionGenerationObserved: 0,
      occurredAtMs: null,
      capturedAtMs: 1,
    });
    return accepted.inboxId;
  }

  it('registers the real owners in one lifecycle and one owner-work registry', () => {
    const stack = buildStack();

    expect(stack.lifecycleRegistry.participantIds()).toEqual([
      'context',
      'cognition-lexical-index',
      'source-library-read-model',
      'cognition-workshop-read-model',
      'cognition-hive-read-model',
      'cognition-source-change-suspender',
      'cognition',
      'connector-capture',
      'agent-runtime',
      'source-evidence',
    ]);
    expect(
      stack.ownerWorkRegistry.participantsForLane('CAPTURE').map((entry) => entry.participantId),
    ).toEqual(['connector-capture-work']);
    expect(
      stack.ownerWorkRegistry.participantsForLane('MAINTENANCE').map((entry) => entry.participantId),
    ).toEqual(['data-lifecycle', 'cognition-lexical-index', 'read-models']);
    // F1-05: cg_operations is the MODEL lane's real owner truth.
    expect(
      stack.ownerWorkRegistry.participantsForLane('MODEL').map((entry) => entry.participantId),
    ).toEqual(['cognition']);
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'app_durable_jobs'",
      )?.n,
    ).toBe(0);
  });

  it('delivers an actual Context pack through the CoreStack Runtime and Gateway composition', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const stack = buildCoreStack({
      database: db,
      installationId: 'installation-test',
      requestedDataDir: dir,
      credentials,
      codexProbe: { probeCodex: () => Promise.resolve(DETECTED) },
      codexPluginProbe: { probeCodexPlugin: () => Promise.resolve(PLUGIN_INSTALLED) },
    });
    try {
      await stack.agentGateway.syncCatalog({ initialDeploymentSync: true });
      const handshake = await stack.agentGateway.handleBootstrapHandshake({
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'context-session-1',
        sessionStartSource: 'startup',
      });
      const registration = stack.agentGateway.listAgents()[0];
      if (registration === undefined || handshake.bindingKeychainAccount === null) {
        throw new Error('CoreStack must provision the real Codex binding before Context delivery');
      }
      const bindingSecret = await credentials.read(
        AGENT_BINDING_CREDENTIAL_SERVICE,
        handshake.bindingKeychainAccount,
      );
      if (bindingSecret === null) throw new Error('binding secret missing');
      const project = stack.userControl.createProject('Context composition project');
      stack.userControl.setAgentDefaultProject(registration.agentRegistrationId, project.projectId);
      stack.dataLifecycle.grantScopedUse({
        useKind: 'CONTEXT_DELIVERY',
        userId: stack.userControl.getState().userId,
        agentRegistrationId: registration.agentRegistrationId,
        projectId: project.projectId,
      });

      const response = await stack.agentGateway.handleContextDelivery({
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'context-session-1',
        nativeTurnId: 'context-turn-1',
        taskText: 'Do not persist this Context query.',
        projectHint: { cwd: '/synthetic/context-project' },
      }, bindingSecret);

      expect(response).toMatchObject({
        outcome: 'DELIVERED_EMPTY',
        contextText: '',
        contextPackIdentity: expect.any(String),
        runId: expect.any(String),
        explanationSummary: {
          includedCount: 0,
          excludedCount: 0,
          truncated: false,
        },
      });
      expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ct_context_packs')?.n).toBe(1);
      expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_run_coordination_records')?.n).toBe(1);
      expect(JSON.stringify(db.all('SELECT * FROM ct_context_packs'))).not.toContain('Do not persist this Context query.');
    } finally {
      await stack.durableWorkRunner.stop();
    }
  });

  it('persists the F1-10 deletion graph in read-before-cognition order', async () => {
    seedTurnAndAccept();
    const stack = buildStack();
    try {
      await stack.durableWorkRunner.runDueNow();
      const source = db.get<{ source_id: string }>(
        'SELECT source_id FROM se_sources WHERE source_kind = \'AGENT_CONVERSATION\'',
      );
      expect(source).toBeDefined();
      if (source === undefined) {
        throw new Error('captured conversation must have a Source before its deletion is tested');
      }

      expect(stack.dataLifecycle.requestDeleteSource(source.source_id)).toMatchObject({
        completed: true,
      });
      expect(
        db.all<{ participant_name: string; participant_order: number }>(
          `SELECT participant_name, participant_order
           FROM dl_lifecycle_participant_results
           ORDER BY participant_order`,
        ),
      ).toEqual([
        { participant_name: 'context', participant_order: 0 },
        { participant_name: 'cognition-lexical-index', participant_order: 1 },
        { participant_name: 'source-library-read-model', participant_order: 2 },
        { participant_name: 'cognition-workshop-read-model', participant_order: 3 },
        { participant_name: 'cognition-hive-read-model', participant_order: 4 },
        { participant_name: 'cognition-source-change-suspender', participant_order: 5 },
        { participant_name: 'cognition', participant_order: 6 },
        { participant_name: 'connector-capture', participant_order: 7 },
        { participant_name: 'agent-runtime', participant_order: 8 },
        { participant_name: 'source-evidence', participant_order: 9 },
      ]);
    } finally {
      await stack.durableWorkRunner.stop();
    }
  });

  it('drains a pending capture row end-to-end and completes maintenance through the same registry', async () => {
    const inboxId = seedTurnAndAccept();
    const targetKey = [
      'turn-2', 'registration-1', 'installation-1', 'session-1', 'native-turn-2', 'project-1',
    ].join('\u0000');
    db.run(
      `INSERT INTO dl_deletion_generations
         (target_type, target_key, generation, updated_at_ms)
       VALUES ('source', ?, 1, 1)`,
      targetKey,
    );
    db.run(
      `INSERT INTO dl_deletion_tombstones
         (tombstone_id, target_type, target_key, generation, source_generation, created_at_ms)
       VALUES ('tombstone-1', 'source', ?, 1, 0, 1)`,
      targetKey,
    );
    db.run(
      `INSERT INTO dl_lifecycle_operations
         (operation_id, operation_kind, target_identity_kind, target_type, target_key,
          source_id, turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, project_id,
          deletion_generation, source_generation, status, created_at_ms)
       VALUES ('operation-pending', 'DELETE_SOURCE', 'TURN_SCOPED', 'source', ?,
               NULL, 'turn-2', 'registration-1', 'installation-1', 'session-1',
               'native-turn-2', 'project-1', 1, 0, 'pending', 1)`,
      targetKey,
    );
    db.run(
      `INSERT INTO dl_lifecycle_participant_results
         (operation_id, participant_name, participant_order, status,
          attempts, next_retry_at_ms)
       VALUES ('operation-pending', 'connector-capture', 0, 'pending', 0, 1)`,
    );

    // Staging reconciliation and first boot build through the same function.
    const reconciled = buildStack();
    reconciled.dataLifecycle.replayDeletionBarriers();
    // The seeded pending operation was re-driven to completion. The terminal
    // receipt remains observable for the bounded retention window; the
    // tombstone barrier remains the deletion authority indefinitely.
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM dl_lifecycle_operations WHERE operation_id = 'operation-pending'",
      )?.n,
    ).toBe(1);
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM dl_lifecycle_participant_results WHERE operation_id = 'operation-pending'",
      )?.n,
    ).toBe(6);
    expect(
      db.all<{ participant_name: string; status: string }>(
        `SELECT participant_name, status
         FROM dl_lifecycle_participant_results
         WHERE operation_id = 'operation-pending'
         ORDER BY participant_order`,
      ),
    ).toEqual([
      { participant_name: 'source-library-read-model', status: 'completed' },
      { participant_name: 'cognition-workshop-read-model', status: 'completed' },
      { participant_name: 'cognition-hive-read-model', status: 'completed' },
      { participant_name: 'connector-capture', status: 'completed' },
      { participant_name: 'agent-runtime', status: 'completed' },
      { participant_name: 'source-evidence', status: 'completed' },
    ]);
    expect(
      db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM dl_deletion_tombstones WHERE target_key = ?',
        targetKey,
      )?.n,
    ).toBe(1);

    const attempted = await reconciled.durableWorkRunner.runDueNow();
    expect(attempted).toBeGreaterThan(0);
    const stored = reconciled.connectorInbox.get(inboxId);
    expect(stored?.lastErrorCode).toBeNull();
    expect(stored).toMatchObject({ status: 'committed', payload: null });
    expect(stored?.sourceRevisionId).not.toBeNull();
    expect(
      db.get<{ n: number; payload: string }>(
        `SELECT COUNT(*) AS n FROM se_source_revisions`,
      )?.n,
    ).toBe(1);
    expect(
      db.get<{ payload: string }>('SELECT payload FROM se_content_objects'),
    ).toEqual({ payload: 'pending capture body' });
    await reconciled.durableWorkRunner.stop();
  });

  it('recovers an expired capture lease at stack build instead of mid-flight', async () => {
    const inboxId = seedTurnAndAccept();
    const stack = buildStack();
    const [claim] = stack.connectorInbox.claimDue(Date.now(), 1, 30_000);
    expect(claim?.record.inboxId).toBe(inboxId);
    // Simulate the process dying mid-claim: the lease is now in the past.
    db.run('UPDATE lag_connector_inbox SET lease_until_ms = 1 WHERE inbox_id = ?', inboxId);

    const rebuilt = buildCoreStack({
      database: db,
      installationId: 'installation-test',
      requestedDataDir: dir,
      credentials: new InMemorySecureCredentialStore(),
    });

    expect(rebuilt.connectorInbox.get(inboxId)).toMatchObject({
      status: 'retry_wait',
      lastErrorCode: 'CONNECTOR_INBOX_LEASE_EXPIRED',
      claimToken: null,
    });
    expect(rebuilt.connectorInbox.get(inboxId)?.retryCount).toBe(0);
    await stack.durableWorkRunner.stop();
    await rebuilt.durableWorkRunner.stop();
  });

  it('consumes the catalog MODEL concurrency for the lane config (F1: exactly 1)', async () => {
    const stack = buildStack();
    // cognition.model.concurrency is a real configuration value; the runner's
    // MODEL lane consumes its effective value (fixed at 1 in F1).
    expect(stack.configurationCatalog.effectiveModelConcurrency()).toBe(1);
    expect(stack.durableWorkRunner.laneConcurrency('MODEL')).toBe(
      stack.configurationCatalog.effectiveModelConcurrency(),
    );
    await stack.durableWorkRunner.stop();
  });

  it('wires the ProfileFingerprintPort (S-5): a model-processing check resolves the stored credential fingerprint', async () => {
    const stack = buildStack();
    const saved = await stack.modelProfiles.saveLlmProfile({
      endpointUrl: 'http://localhost:11434/v1/chat/completions',
      modelId: 'qwen3-synthetic',
      credential: { action: 'set', secret: 'sk-s5-wiring-proof-secret' },
      inputBudgetTokens: 4096,
      outputBudgetTokens: 1024,
      timeoutMs: 30000,
    });
    const expectedFingerprint = saved.credentialFingerprint;
    expect(expectedFingerprint).toMatch(/^sha256:/);

    const userId = stack.userControl.getState().userId;
    stack.dataLifecycle.grantScopedUse({
      useKind: 'COGNITION_MODEL_PROCESSING',
      userId,
      processingLocation: 'LOCAL',
      providerId: saved.profileId,
      profileGeneration: 1,
    });
    const eligibility = stack.dataLifecycle.checkEligibility({
      useKind: 'COGNITION_MODEL_PROCESSING',
      scope: {
        userId,
        agentRegistrationId: null,
        projectId: null,
        sourceId: null,
        operationId: null,
        processingLocation: 'LOCAL',
        providerId: saved.profileId,
        profileGeneration: 1,
      },
    });
    expect(eligibility.eligible).toBe(true);
    expect(eligibility.profileFingerprint).toBe(expectedFingerprint);
    // An unknown provider resolves to no fingerprint, never a guess.
    const unknown = stack.dataLifecycle.checkEligibility({
      useKind: 'COGNITION_MODEL_PROCESSING',
      scope: {
        userId,
        agentRegistrationId: null,
        projectId: null,
        sourceId: null,
        operationId: null,
        processingLocation: 'LOCAL',
        providerId: 'missing-profile',
        profileGeneration: 1,
      },
    });
    expect(unknown.eligible).toBe(false);
    expect(unknown.profileFingerprint).toBeNull();
    await stack.durableWorkRunner.stop();
  });
});
