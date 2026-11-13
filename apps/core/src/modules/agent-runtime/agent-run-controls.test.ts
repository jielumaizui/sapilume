import { describe, expect, it } from 'vitest';
import type { ContextExposureRecord, RunCoordinationRecord } from './agent-runtime-contract.js';
import { deriveRunSuggestion } from './agent-run-controls.js';

const run = (overrides: Partial<RunCoordinationRecord> = {}): RunCoordinationRecord => ({
  runId: 'run-1',
  runKey: 'run-key-1',
  turnId: 'turn-1',
  restoreEpoch: 0,
  revision: 1,
  fidelity: 'TURN_BOUNDED',
  agentRegistrationId: 'agent-1',
  connectorInstallationId: 'installation-1',
  agentSessionGeneration: 1,
  nativeSessionId: 'session-1',
  nativeTurnId: 'native-turn-1',
  initialContextEligible: true,
  conversationCaptureGeneration: 0,
  contextPermissionGeneration: 1,
  deletionGenerationObserved: 0,
  refreshLimit: 2,
  contextConfigRevision: 0,
  contextTimeoutMs: 1_500,
  contextMaxItems: 20,
  contextMaxChars: 2_200,
  policyCandidateId: null,
  policyEvaluationId: null,
  policyValidityGeneration: null,
  policyPayloadDigest: null,
  policyExpiresAtMs: null,
  modelSwitchRevision: 0,
  observability: 'OBSERVABLE',
  state: 'OPEN',
  stopObservedAtMs: null,
  closeReason: null,
  runStopResult: null,
  endCommandId: null,
  dismissedReasons: [],
  createdAtMs: 1,
  lastObservedAtMs: 1,
  closedAtMs: null,
  ...overrides,
});

const exposure = (overrides: Partial<ContextExposureRecord> = {}): ContextExposureRecord => ({
  exposureId: 'exposure-1',
  runId: 'run-1',
  requestId: 'request-1',
  attemptNo: 1,
  requestKind: 'INITIAL',
  status: 'SETTLED',
  outcome: 'TIMEOUT',
  detailCode: 'CONTEXT_DEADLINE_EXCEEDED',
  contextPackIdentity: null,
  durationMs: 1_500,
  handoff: 'NOT_ATTEMPTED',
  createdAtMs: 1,
  settledAtMs: 2,
  ...overrides,
});

describe('bounded Run suggestions', () => {
  it('returns only the highest current undismissed reason', () => {
    const current = {
      run: run(),
      latestExposure: exposure(),
      deliveryAccessAvailable: false,
      connectionAvailable: false,
      evidenceIssueDetailCode: 'EXCLUDED_SOURCE_DELETED',
    } as const;
    expect(deriveRunSuggestion(current)).toEqual({
      reason: 'DELIVERY_ACCESS_UNAVAILABLE',
      detailCode: 'AGENT_CONNECTION_UNAVAILABLE',
    });
    expect(deriveRunSuggestion({ ...current, run: run({ dismissedReasons: ['DELIVERY_ACCESS_UNAVAILABLE'] }), connectionAvailable: true })).toEqual({
      reason: 'CONTEXT_ATTEMPT_FAILED',
      detailCode: 'CONTEXT_DEADLINE_EXCEEDED',
    });
    expect(
      deriveRunSuggestion({
        ...current,
        run: run({ dismissedReasons: ['DELIVERY_ACCESS_UNAVAILABLE', 'CONTEXT_ATTEMPT_FAILED'] }),
        connectionAvailable: true,
        deliveryAccessAvailable: true,
        latestExposure: exposure({ outcome: 'PREPARED', detailCode: null, contextPackIdentity: 'pack-1' }),
      }),
    ).toEqual({ reason: 'EVIDENCE_GAP_OR_CONFLICT', detailCode: 'EXCLUDED_SOURCE_DELETED' });
  });

  it('does not infer a problem from EMPTY, an old run, or an ineligible run', () => {
    const input = {
      run: run(),
      latestExposure: exposure({ outcome: 'EMPTY', detailCode: null, contextPackIdentity: 'pack-empty' }),
      deliveryAccessAvailable: true,
      connectionAvailable: true,
      evidenceIssueDetailCode: null,
    } as const;
    expect(deriveRunSuggestion(input)).toBeNull();
    expect(deriveRunSuggestion({ ...input, run: run({ state: 'ENDED', closeReason: 'NATIVE_TURN_END', closedAtMs: 2 }) })).toBeNull();
    expect(deriveRunSuggestion({ ...input, run: run({ initialContextEligible: false }) })).toBeNull();
  });
});
