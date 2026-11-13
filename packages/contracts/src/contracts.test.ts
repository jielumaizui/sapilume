import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES,
  AgentConnectorContextDeliveryRequestSchema,
  AgentConnectorContextDeliveryResponseSchema,
  AgentConnectorEventEnvelopeSchema,
  AgentConnectorRunContextRequestSchema,
  AgentConnectorRunContextResponseSchema,
  agentConnectorAcceptanceIsSuccessful,
  agentConnectorContextForInjection,
  agentConnectorCapabilityFingerprint,
  agentConnectorNativeEventKey,
} from './agent-connector-contract.js';
import { CLAUDE_CODE_INSTALLATION_ID_PATTERN } from './claude-code-connector-extension-contract.js';
import { CLINE_INSTALLATION_ID_PATTERN, isClineSyntheticUserMetadata } from './cline-connector-extension-contract.js';
import { CodexCognitionCommandRequestSchema, CodexHostProcessIdentitySchema, canonicalProcessStartMarker } from './codex-connector-extension-contract.js';
import { refineCognitionCommandIntent } from './cognition-command-contract.js';
import {
  installationAgentBindingCredentialAccountV2,
  installationBootstrapCredentialAccountV2,
  installationCredentialNamespaceV2,
  modelProfileCredentialAccount,
  modelProfileCredentialService,
} from './credential-account.js';
import { HERMES_INSTALLATION_ID_PATTERN } from './hermes-connector-extension-contract.js';
import { OPENCLAW_INSTALLATION_ID_PATTERN, openClawInstallationIdPathForDataDir } from './openclaw-connector-extension-contract.js';
import { OPENCODE_INSTALLATION_ID_PATTERN } from './opencode-connector-extension-contract.js';
import { RuntimeDescriptorSchema } from './runtime-descriptor.js';

const uuid = '12345678-1234-1234-1234-123456789abc';

describe('shared connector contracts', () => {
  it('distinguishes native Cline synthetic reminders from human input and malformed metadata', () => {
    expect(isClineSyntheticUserMetadata({ userRunSpan: 0 })).toBe(true);
    for (const metadata of [undefined, null, {}, { userRunSpan: 1 }, { userRunSpan: '0' }, 0, '0']) {
      expect(isClineSyntheticUserMetadata(metadata)).toBe(false);
    }
  });

  it('binds a capability fingerprint to the exact agent, surface and contract version', () => {
    const first = agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'hook' });
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    expect(first).toBe(agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'hook' }));
    expect(first).not.toBe(agentConnectorCapabilityFingerprint({ agentType: 'cline', surfaceId: 'hook' }));
    expect(AGENT_CONNECTOR_CONTRACT_VERSION).toBe(17);
  });

  it('keeps exact native message identities distinct without delimiter collisions', () => {
    const event = { messageId: 'message', sessionId: 'a:b', turnId: 'c', parentSessionId: null, parentTurnId: null, role: 'ASSISTANT' } as const;
    const identities = [
      event,
      { ...event, sessionId: 'a', turnId: 'b:c' },
      { ...event, sessionId: 'other-session' },
      { ...event, turnId: 'other-turn' },
      { ...event, messageId: 'other-message' },
    ].map(agentConnectorNativeEventKey);
    expect(new Set(identities).size).toBe(5);
    expect(agentConnectorNativeEventKey({ ...event })).toBe(identities[0]);
    expect(agentConnectorNativeEventKey(null)).toBe('');
    expect(agentConnectorNativeEventKey(undefined)).toBe('');
    expect(identities).not.toContain('');
  });

  it('owns the exact two successful connector event acceptance outcomes', () => {
    const outcomes = [
      'ACCEPTED',
      'NO_CHANGE_IDEMPOTENT',
      'SOURCE_EVENT_CONFLICT',
      'DATA_USE_DENIED',
      'AGENT_DISABLED',
      'CAPTURE_BACKPRESSURE',
      'DISCARDED_DELETED_GENERATION',
      'STALE_AGENT_SESSION',
    ] as const;

    expect(outcomes.filter(agentConnectorAcceptanceIsSuccessful)).toEqual(['ACCEPTED', 'NO_CHANGE_IDEMPOTENT']);
  });

  it('rejects role, finality, continuity and byte-budget contradictions at the shared wire', () => {
    const event = {
      agentType: 'codex',
      surfaceId: 'hook',
      connectorInstallationId: uuid,
      capabilityFingerprint: 'a'.repeat(64),
      nativeSessionId: 'session',
      nativeTurnId: 'turn',
      schemaVersion: 2,
      nativeEvent: null,
      eventKind: 'USER_PROMPT_SUBMITTED',
      role: 'USER',
      finality: null,
      bridgeRequestId: uuid,
      cursor: 'cursor',
      gap: null,
      cwdHint: null,
      payload: 'hello',
      occurredAtMs: 1,
      capturedAtMs: 2,
    } as const;
    expect(AgentConnectorEventEnvelopeSchema.safeParse(event).success).toBe(true);
    const { nativeEvent: _native, ...oldWire } = event;
    expect(AgentConnectorEventEnvelopeSchema.safeParse(oldWire).success).toBe(false);
    const native = { messageId: 'message', sessionId: 'session', turnId: 'turn', parentSessionId: null, parentTurnId: null, role: 'ASSISTANT' };
    const assistantMessage = { ...event, eventKind: 'ASSISTANT_STOP_OBSERVED', role: 'ASSISTANT', finality: 'TERMINAL', nativeEvent: native };
    expect(AgentConnectorEventEnvelopeSchema.safeParse(assistantMessage).success).toBe(true);
    expect(AgentConnectorEventEnvelopeSchema.safeParse({ ...assistantMessage, nativeEvent: { ...native, turnId: 'foreign' } }).success).toBe(false);
    expect(AgentConnectorEventEnvelopeSchema.safeParse({ ...event, nativeEvent: native }).success).toBe(false);
    expect(
      AgentConnectorEventEnvelopeSchema.safeParse({
        ...assistantMessage,
        nativeEvent: { ...native, sessionId: 'child', turnId: 'child-turn', parentSessionId: 'session', parentTurnId: 'turn', role: 'DELEGATED_INPUT' },
      }).success,
    ).toBe(true);

    expect(
      AgentConnectorEventEnvelopeSchema.safeParse({
        ...event,
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        role: 'ASSISTANT',
        finality: 'TERMINAL',
      }).success,
    ).toBe(true);
    expect(AgentConnectorEventEnvelopeSchema.safeParse({ ...event, role: 'ASSISTANT' }).success).toBe(false);
    expect(AgentConnectorEventEnvelopeSchema.safeParse({ ...event, finality: 'TERMINAL' }).success).toBe(false);
    expect(AgentConnectorEventEnvelopeSchema.safeParse({ ...event, gap: { code: 'GAP', afterCursor: null } }).success).toBe(false);
    expect(
      AgentConnectorEventEnvelopeSchema.safeParse({
        ...event,
        cursor: null,
        payload: 'x'.repeat(AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES + 1),
      }).success,
    ).toBe(false);
  });

  it('bounds an explicit Context delivery task by UTF-8 bytes', () => {
    const request = {
      agentType: 'codex',
      surfaceId: 'hook',
      connectorInstallationId: uuid,
      capabilityFingerprint: 'a'.repeat(64),
      nativeSessionId: 'session',
      nativeTurnId: 'turn',
      taskText: '😀'.repeat(AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES / 4),
      cwdHint: null,
    };
    expect(AgentConnectorContextDeliveryRequestSchema.safeParse(request).success).toBe(true);
    expect(AgentConnectorContextDeliveryRequestSchema.safeParse({ ...request, taskText: `${request.taskText}a` }).success).toBe(false);
  });

  it('applies the shared cognition intent rules at the Codex wire', () => {
    const request = {
      connectorInstallationId: uuid,
      operation: 'REMEMBER',
      commandText: 'remember this',
      evidenceRefs: null,
      exactQuote: null,
      cognitionId: null,
      cwdHint: null,
      idempotencyKey: 'command-1',
      bridgeRequestId: uuid,
    };
    expect(CodexCognitionCommandRequestSchema.safeParse(request).success).toBe(true);
    expect(CodexCognitionCommandRequestSchema.safeParse({ ...request, operation: 'CORRECT' }).success).toBe(false);
    expect(CodexCognitionCommandRequestSchema.safeParse({ ...request, operation: 'CORRECT', cognitionId: 'cognition-1' }).success).toBe(true);
  });

  it('keeps runtime and agent-specific identities strict without a fixed agent switch', () => {
    for (const pattern of [
      CLAUDE_CODE_INSTALLATION_ID_PATTERN,
      CLINE_INSTALLATION_ID_PATTERN,
      HERMES_INSTALLATION_ID_PATTERN,
      OPENCLAW_INSTALLATION_ID_PATTERN,
      OPENCODE_INSTALLATION_ID_PATTERN,
    ]) {
      expect(pattern.test(uuid)).toBe(true);
      expect(pattern.test('not-an-id')).toBe(false);
    }
    expect(openClawInstallationIdPathForDataDir('/data')).toBe(join('/data', 'agent-extensions', 'openclaw', '.sapilume-installation-id'));
    expect(canonicalProcessStartMarker('  one   two ')).toBe('one two');
    expect(CodexHostProcessIdentitySchema.safeParse({ pid: 2, startedAt: 'one two' }).success).toBe(true);
    expect(
      RuntimeDescriptorSchema.safeParse({
        schemaVersion: 2,
        runtimeId: 'runtime',
        installationId: 'installation',
        bootstrapCredentialAccount: 'account',
        pid: 2,
        port: 4317,
        canonicalUrl: 'http://127.0.0.1:4317/',
        startedAtMs: 1,
      }).success,
    ).toBe(true);
    expect(
      RuntimeDescriptorSchema.safeParse({
        schemaVersion: 2,
        runtimeId: 'runtime',
        installationId: 'installation',
        bootstrapCredentialAccount: 'account',
        pid: 2,
        port: 4318,
        canonicalUrl: 'http://127.0.0.1:4317/',
        startedAtMs: 1,
      }).success,
    ).toBe(false);
  });

  it('enforces the shared cognition intent and credential namespaces directly', () => {
    const issues: unknown[] = [];
    const context = { addIssue: (issue: unknown) => issues.push(issue) };
    refineCognitionCommandIntent(
      {
        operation: 'CORRECT',
        evidenceRefs: ['span-1'],
        exactQuote: 'quote',
        cognitionId: null,
      },
      context as never,
    );
    expect(issues).toHaveLength(3);
    refineCognitionCommandIntent(
      {
        operation: 'FORGET',
        evidenceRefs: null,
        exactQuote: 'quote',
        cognitionId: 'cognition-1',
      },
      context as never,
    );
    expect(issues).toHaveLength(4);
    refineCognitionCommandIntent(
      {
        operation: 'REMEMBER',
        evidenceRefs: null,
        exactQuote: null,
        cognitionId: 'cognition-1',
      },
      context as never,
    );
    expect(issues).toHaveLength(5);
    const namespace = installationCredentialNamespaceV2('installation-1');
    expect(namespace).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(installationBootstrapCredentialAccountV2('installation-1')).toBe(`sapilume-v2-${namespace}`);
    expect(installationAgentBindingCredentialAccountV2('installation-1', 'claude-code')).toBe(`sapilume-v2-${namespace}-agent-claude-code`);
    expect(() => installationCredentialNamespaceV2('')).toThrow(/bounded installation identity/u);
    expect(() => installationAgentBindingCredentialAccountV2('installation-1', 'Claude Code')).toThrow(/canonical Agent type/u);
    expect(modelProfileCredentialService('RERANKER')).toBe('com.sapilume.cognition-model.reranker');
    expect(modelProfileCredentialAccount('LLM', 'profile-1', 'version-1')).toBe('llm-profile-1-version-1');
    expect(() => modelProfileCredentialAccount('LLM', '', 'bad version')).toThrow(/canonical profile/u);
  });

  it('requires Context delivery data exactly for frozen PREPARED or EMPTY results', () => {
    const base = {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
    } as const;
    const values = ['context', 'pack', 'run', 'exposure', { includedCount: 1, excludedCount: 0, truncated: false, reasonCodes: [] }] as const;
    const payloadForMask = (mask: number) => ({
      contextText: (mask & 1) === 0 ? null : values[0],
      contextPackIdentity: (mask & 2) === 0 ? null : values[1],
      runId: (mask & 4) === 0 ? null : values[2],
      exposureId: (mask & 8) === 0 ? null : values[3],
      explanationSummary: (mask & 16) === 0 ? null : values[4],
    });
    const deliveryOutcomes = ['PREPARED', 'EMPTY'] as const;
    const nonDeliveryOutcomes = [
      'TIMEOUT',
      'INDEX_STALE',
      'UNAVAILABLE',
      'REJECTED',
      'AGENT_DISABLED',
      'DISCARDED_DELETED_GENERATION',
      'STALE_AGENT_SESSION',
    ] as const;

    for (let mask = 0; mask < 32; mask += 1) {
      for (const outcome of deliveryOutcomes) {
        expect(AgentConnectorContextDeliveryResponseSchema.safeParse({ ...base, ...payloadForMask(mask), outcome }).success).toBe(mask === 31);
      }
      for (const outcome of nonDeliveryOutcomes) {
        expect(AgentConnectorContextDeliveryResponseSchema.safeParse({ ...base, ...payloadForMask(mask), outcome }).success).toBe(mask === 0 || mask === 12);
      }
    }
  });

  it('exposes host-injectable Context only for PREPARED results', () => {
    const frozen = {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      contextPackIdentity: 'pack',
      runId: 'run',
      exposureId: 'exposure',
      explanationSummary: { includedCount: 1, excludedCount: 0, truncated: false, reasonCodes: [] as string[] },
    } as const;
    expect(agentConnectorContextForInjection({ ...frozen, outcome: 'PREPARED', contextText: 'context' })).toBe('context');
    expect(agentConnectorContextForInjection({ ...frozen, outcome: 'EMPTY', contextText: '' })).toBeNull();
  });

  it('bounds explicit Run Context queries by Unicode scalar and keeps response identities coherent', () => {
    const request = {
      agentType: 'codex',
      surfaceId: 'tui',
      connectorInstallationId: 'installation-1',
      capabilityFingerprint: 'a'.repeat(64),
      runId: 'run-1',
      baseExposureId: 'exposure-1',
      requestId: '92720911-ea70-418c-90b2-d37806b8a16e',
      queryText: 'supplemental context',
    };
    expect(AgentConnectorRunContextRequestSchema.safeParse(request).success).toBe(true);
    expect(AgentConnectorRunContextRequestSchema.safeParse({ ...request, queryText: '' }).success).toBe(false);
    expect(AgentConnectorRunContextRequestSchema.safeParse({ ...request, queryText: 'x'.repeat(4_001) }).success).toBe(false);
    expect(AgentConnectorRunContextRequestSchema.safeParse({ ...request, queryText: '\ud800' }).success).toBe(false);
    expect(AgentConnectorRunContextRequestSchema.safeParse({ ...request, queryText: '\ud800x' }).success).toBe(false);
    expect(AgentConnectorRunContextRequestSchema.safeParse({ ...request, queryText: '\udc00' }).success).toBe(false);
    expect(AgentConnectorRunContextRequestSchema.safeParse({ ...request, queryText: '😀'.repeat(4_000) }).success).toBe(true);

    const response = {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'TIMEOUT',
      contextText: null,
      contextPackIdentity: null,
      runId: 'run-1',
      exposureId: 'exposure-2',
      explanationSummary: null,
      detailCode: 'TIMEOUT',
    } as const;
    expect(AgentConnectorRunContextResponseSchema.safeParse(response).success).toBe(true);
    expect(AgentConnectorRunContextResponseSchema.safeParse({ ...response, exposureId: null }).success).toBe(false);
    expect(AgentConnectorRunContextResponseSchema.safeParse({ ...response, contextText: 'not frozen' }).success).toBe(false);
    expect(AgentConnectorRunContextResponseSchema.safeParse({ ...response, detailCode: null }).success).toBe(false);
    expect(
      AgentConnectorRunContextResponseSchema.safeParse({
        ...response,
        outcome: 'EMPTY',
        contextText: '',
        contextPackIdentity: 'pack-1',
        explanationSummary: { includedCount: 0, excludedCount: 0, truncated: false, reasonCodes: [] },
        detailCode: 'EMPTY',
      }).success,
    ).toBe(false);
  });
});
