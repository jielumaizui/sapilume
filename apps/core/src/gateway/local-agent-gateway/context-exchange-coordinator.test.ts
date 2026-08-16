import { describe, expect, it, vi } from 'vitest';
import { CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/connector-contract';
import { ContextExchangeCoordinator } from './context-exchange-coordinator.js';

describe('Context exchange transient outcomes', () => {
  it('returns TIMEOUT without a canonical Run identity', async () => {
    const signal = new AbortController().signal;
    const beginTurnAndDeliverContext = vi.fn().mockResolvedValue({
      transient: true,
      outcome: 'TIMEOUT',
      durationMs: 1_500,
    });
    type Dependencies = ConstructorParameters<typeof ContextExchangeCoordinator>[0];
    const coordinator = new ContextExchangeCoordinator({
      userControl: {
        getPrimaryAgentConnection: () => ({
          agentRegistrationId: 'agent-1',
          preference: 'enabled',
        }),
        getState: () => ({ userId: 'user-1' }),
      },
      dataLifecycle: {
        checkEligibility: () => ({ eligible: true, generation: 1 }),
        deletionBarrierFor: () => null,
      },
      sourceEvidence: {
        connectorCapture: { findConversationSourceId: () => null },
      },
      sessions: {},
      agentRuntime: { beginTurnAndDeliverContext },
      authenticateBinding: () => undefined,
      ensureOpenSession: () => ({ generation: 1 }),
      notSynced: () => new Error('NOT_SYNCED'),
    } as unknown as Dependencies);

    const response = await coordinator.deliver({
      agentType: 'codex',
      codexInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      taskText: 'Review the canonical owner',
      cwdHint: null,
    }, 'binding-secret', signal);

    expect(response).toEqual({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome: 'TIMEOUT',
      contextText: null,
      contextPackIdentity: null,
      runId: null,
      explanationSummary: null,
    });
    expect(beginTurnAndDeliverContext).toHaveBeenCalledOnce();
    expect(beginTurnAndDeliverContext.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ signal }),
    );
  });

  it('keeps permission revocation as REJECTED instead of session staleness', async () => {
    let permissionEligible = true;
    const beginTurnAndDeliverContext = vi.fn(async (
      _input: unknown,
      commitDisposition: () => 'ALLOWED' | 'REJECTED' | 'STALE_AGENT_SESSION',
    ) => {
      permissionEligible = false;
      expect(commitDisposition()).toBe('ALLOWED');
      return {
        record: {
          runId: 'run-1',
          turnId: 'context-turn-1',
          agentRegistrationId: 'agent-1',
          connectorInstallationId: 'installation-1',
          agentSessionGeneration: 1,
          nativeSessionId: 'session-1',
          nativeTurnId: 'turn-1',
          contextPermissionGeneration: 1,
          deletionGenerationObserved: 0,
          observability: 'OBSERVABLE',
          state: 'OPEN',
          runStopResult: null,
        },
        delivery: {
          resultId: 'delivery-1',
          runId: 'run-1',
          outcome: 'REJECTED',
          contextPackIdentity: null,
          durationMs: 2,
          createdAtMs: 1,
        },
        content: null,
      };
    });
    type Dependencies = ConstructorParameters<typeof ContextExchangeCoordinator>[0];
    const session = {
      generation: 1,
      connectorInstallationId: 'installation-1',
      activeNativeSessionIds: ['session-1'],
    };
    const coordinator = new ContextExchangeCoordinator({
      userControl: {
        getPrimaryAgentConnection: () => ({
          agentRegistrationId: 'agent-1',
          preference: 'enabled',
        }),
        getState: () => ({ userId: 'user-1' }),
      },
      dataLifecycle: {
        checkEligibility: () => ({ eligible: permissionEligible, generation: 1 }),
        deletionBarrierFor: () => null,
      },
      sourceEvidence: {
        connectorCapture: { findConversationSourceId: () => null },
      },
      sessions: { findOpen: () => session },
      agentRuntime: {
        beginTurnAndDeliverContext,
        explanationSummary: () => null,
      },
      authenticateBinding: () => undefined,
      ensureOpenSession: () => session,
      notSynced: () => new Error('NOT_SYNCED'),
    } as unknown as Dependencies);

    const response = await coordinator.deliver({
      agentType: 'codex',
      codexInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      taskText: 'Use only still-authorized context',
      cwdHint: null,
    }, 'binding-secret', new AbortController().signal);

    expect(response.outcome).toBe('REJECTED');
    expect(response.runId).toBe('run-1');
  });
});
