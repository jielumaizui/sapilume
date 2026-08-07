import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/connector-contract';
import { InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { SqliteAgentRuntimeRepository } from '../../adapters/sqlite/agent-runtime-repository.js';
import { SqliteAgentSessionRepository } from '../../adapters/sqlite/agent-session-repository.js';
import { SqliteConnectorInboxRepository } from '../../adapters/sqlite/connector-inbox-repository.js';
import { SqliteConnectorTurnRepository } from '../../adapters/sqlite/connector-turn-repository.js';
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';
import { ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';
import { COGNITION_COMMAND_TEXT_MAX_CHARS } from '../../modules/cognition/cognition-contract.js';
import { SourceIngestion } from '../../application/source-ingestion.js';
import { detectExplicitCognitionIntent } from '../../application/explicit-intent.js';
import {
  buildCognitionTestStack,
  driveAll,
  type CognitionTestStack,
} from '../../test-support/cognition-harness.js';
import {
  LocalAgentGateway,
  type CodexProbeResult,
  type CodexPluginStatus,
} from './local-agent-gateway.js';

/**
 * F1-06: the capture completion hook. A committed Stop wakes the stream's
 * automatic coverage; an explicit cognition imperative inside a captured user
 * prompt enters the one Cognition.submit (HOOK channel) with the bounded
 * recent-reply target — never a guessed session, never a second pipeline.
 */

const DETECTED: CodexProbeResult = {
  cli: { version: '0.146.0', error: null },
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

describe('conversation commit hook (F1-06 wake + explicit intent)', () => {
  let dir: string;
  let stack: CognitionTestStack;
  let gateway: LocalAgentGateway;
  let bindingSecret: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-commit-hook-'));
    stack = await buildCognitionTestStack(join(dir, 'test.db'));
    const credentials = new InMemorySecureCredentialStore();
    const inbox = new SqliteConnectorInboxRepository(stack.db);
    const turns = new ConnectorTurns(new SqliteConnectorTurnRepository(stack.db));
    const runtime = new AgentRuntime(
      new SqliteAgentRuntimeRepository(stack.db),
      new DeterministicContextPort(),
      1500,
    );
    // The exact core-stack closure: wake + intent submit, inside the capture
    // transaction.
    const conversationCommitHook = (input: {
      eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
      agentRegistrationId: string;
      connectorInstallationId: string;
      nativeSessionId: string;
      projectId: string;
      eventIdentityKey: string;
      promptText: string | null;
    }): void => {
      stack.cognition.noteStreamEventCommitted(input);
      if (input.promptText !== null) {
        const intent = detectExplicitCognitionIntent(input.promptText);
        if (intent !== null) {
          stack.cognition.submit({
            kind: intent.kind,
            channel: 'HOOK',
            commandText: input.promptText.slice(0, COGNITION_COMMAND_TEXT_MAX_CHARS),
            projectId: input.projectId,
            callerIdempotencyKey: `hook-intent ${input.eventIdentityKey}`,
            agentRegistrationId: input.agentRegistrationId,
            targetHint: null,
          });
        }
      }
    };
    gateway = new LocalAgentGateway({
      userControl: stack.userControl,
      probes: {
        codex: {
          installation: { probeCodex: () => Promise.resolve(DETECTED) },
          plugin: { probeCodexPlugin: () => Promise.resolve(PLUGIN_INSTALLED) },
        },
      },
      sessions: new SqliteAgentSessionRepository(stack.db),
      credentials,
      bindingCredentialAccount: () => 'binding-test-codex',
      inbox,
      turns,
      sourceEvidence: stack.sourceEvidence,
      sourceIngestion: new SourceIngestion(stack.sourceEvidence),
      dataLifecycle: stack.dataLifecycle,
      limits: { inboxMaxPendingEvents: 1000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      claimLeaseMs: 30_000,
      agentRuntime: runtime,
      database: stack.db,
      conversationCommitHook,
    });
    await gateway.syncCatalog({ initialDeploymentSync: true });
    const handshake = await gateway.handleBootstrapHandshake({
      agentType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'native-session-1',
      sessionStartSource: 'startup',
    });
    bindingSecret = (await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      handshake.bindingKeychainAccount as string,
    )) as string;
    stack.userControl.setAgentDefaultProject(stack.registrationId, stack.projectId);
    stack.dataLifecycle.grantScopedUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId: stack.userId,
    });
  });

  afterEach(async () => {
    stack.db.close();
    rmSync(dir, { recursive: true, force: true });
    await stack.server.stop();
  });

  function envelope(overrides: Partial<{
    nativeTurnId: string;
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    payload: string;
    bridgeRequestId: string;
  }> = {}) {
    const eventKind = overrides.eventKind ?? 'USER_PROMPT_SUBMITTED';
    return {
      schemaVersion: 1 as const,
      connectorType: 'codex' as const,
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'native-session-1',
      nativeTurnId: overrides.nativeTurnId ?? 'turn-1',
      eventKind,
      bridgeRequestId: overrides.bridgeRequestId ?? `bridge-${eventKind}-${overrides.nativeTurnId ?? 'turn-1'}`,
      stopHookActive: eventKind === 'ASSISTANT_STOP_OBSERVED' ? false : null,
      projectHint: null,
      payload: overrides.payload ?? 'just a plain conversation text',
      occurredAtMs: null,
      capturedAtMs: Date.now(),
    };
  }

  async function commitEvent(
    overrides: Parameters<typeof envelope>[0],
  ): Promise<string> {
    const acceptance = await gateway.handleExchangeEvent(envelope(overrides), bindingSecret);
    expect(acceptance.outcome).toBe('ACCEPTED');
    expect(gateway.drainInboxEvent(acceptance.inboxId as string)).toBe('committed');
    return acceptance.inboxId as string;
  }

  it('a committed Stop wakes the stream’s automatic coverage work', async () => {
    await commitEvent({ nativeTurnId: 'turn-1', payload: 'plain prompt text' });
    await commitEvent({
      nativeTurnId: 'turn-1',
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      payload: 'the agent reply',
    });
    const state = stack.db.get<{ subject_kind: string; native_session_id: string }>(
      "SELECT subject_kind, native_session_id FROM cg_distillation_states WHERE subject_kind = 'CONVERSATION_STREAM'",
    );
    expect(state).toMatchObject({ native_session_id: 'native-session-1' });
    const operation = stack.db.get<{ state: string; priority: number }>(
      `SELECT operation.state, trigger.priority FROM cg_operations AS operation
       JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
       WHERE trigger.kind = 'AUTOMATIC_WINDOW'`,
    );
    expect(operation).toBeDefined();
    expect(operation?.priority).toBe(10);
    // No explicit intent in a plain prompt: no command exists.
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_explicit_commands')?.n).toBe(0);

    await driveAll(stack);
    expect(
      stack.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_coverage_segments WHERE kind = 'COVERED'",
      )?.n,
    ).toBe(1);
  });

  it('a captured explicit intent enters the one submit with the bounded recent-reply target', async () => {
    await commitEvent({ nativeTurnId: 'turn-1', payload: 'when is the release?' });
    await commitEvent({
      nativeTurnId: 'turn-1',
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      payload: 'the release freezes on Friday',
    });
    // The user then says the explicit thing in the conversation itself.
    stack.server.interpretations = [{ statement: 'The release freezes on Friday.' }];
    await commitEvent({ nativeTurnId: 'turn-2', payload: '记住：发布窗口在周五冻结' });

    const command = stack.db.get<{ channel: string; operation_id: string }>(
      "SELECT channel, operation_id FROM cg_explicit_commands WHERE channel = 'HOOK'",
    );
    expect(command).toBeDefined();
    await driveAll(stack);
    const view = stack.cognition.commandView(command?.operation_id as string);
    expect(view?.finalResult).toBe('SAVED');
    // The level-3 target: the bounded most recent Agent reply in the Project.
    // Resolve the exact revision this command produced, then its BASIS set.
    const head = stack.db.get<{ current_revision_id: string }>(
      'SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = ?',
      view?.finalCognitionId as string,
    );
    expect(head).toBeDefined();
    const basisSpanIds = stack.db
      .all<{ evidence_span_id: string }>(
        `SELECT evidence_span_id FROM cg_revision_evidence
         WHERE cognitive_revision_id = ? AND link_role = 'BASIS'`,
        head?.current_revision_id as string,
      )
      .map((row) => row.evidence_span_id);
    const stopSpan = stack.db.get<{ evidence_span_id: string; role: string }>(
      `SELECT span.evidence_span_id, evidence.role FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
       WHERE evidence.role = 'AGENT_GENERATED'`,
    );
    expect(stopSpan).toBeDefined();
    expect(basisSpanIds).toContain(stopSpan?.evidence_span_id as string);
  });

  it('a plain prompt creates no command, and a replayed event fires nothing twice', async () => {
    const inboxId = await commitEvent({ nativeTurnId: 'turn-1', payload: '普通的对话内容' });
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_explicit_commands')?.n).toBe(0);
    // Replay of the same event: the drain is a no-op and nothing re-fires.
    expect(gateway.drainInboxEvent(inboxId)).toBe('already-terminal');

    // Now the intent text: exactly one HOOK command, idempotent by event.
    stack.server.interpretations = [{ statement: 'Synthetic statement.' }];
    await commitEvent({ nativeTurnId: 'turn-2', payload: '请记住：周三站会改到下午' });
    expect(
      stack.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_explicit_commands WHERE channel = 'HOOK'",
      )?.n,
    ).toBe(1);
  });
});
