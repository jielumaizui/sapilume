import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES,
  AgentConnectorEventEnvelopeSchema,
  AgentConnectorContextDeliveryResponseSchema,
  agentConnectorCapabilityFingerprint,
} from './agent-connector-contract.js';
import { CLAUDE_CODE_INSTALLATION_ID_PATTERN } from './claude-code-connector-extension-contract.js';
import { CLINE_INSTALLATION_ID_PATTERN } from './cline-connector-extension-contract.js';
import { CodexHostProcessIdentitySchema, canonicalProcessStartMarker } from './codex-connector-extension-contract.js';
import { HERMES_INSTALLATION_ID_PATTERN } from './hermes-connector-extension-contract.js';
import { OPENCLAW_INSTALLATION_ID_PATTERN, openClawInstallationIdPathForDataDir } from './openclaw-connector-extension-contract.js';
import { OPENCODE_INSTALLATION_ID_PATTERN } from './opencode-connector-extension-contract.js';
import { RuntimeDescriptorSchema } from './runtime-descriptor.js';
import { refineCognitionCommandIntent } from './cognition-command-contract.js';
import {
  installationAgentBindingCredentialAccountV2,
  installationBootstrapCredentialAccountV2,
  installationCredentialNamespaceV2,
  modelProfileCredentialAccount,
  modelProfileCredentialService,
} from './credential-account.js';

const uuid = '12345678-1234-1234-1234-123456789abc';

describe('shared connector contracts', () => {
  it('binds a capability fingerprint to the exact agent, surface and contract version', () => {
    const first = agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'hook' });
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    expect(first).toBe(agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'hook' }));
    expect(first).not.toBe(agentConnectorCapabilityFingerprint({ agentType: 'cline', surfaceId: 'hook' }));
    expect(AGENT_CONNECTOR_CONTRACT_VERSION).toBe(14);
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
        operation: 'REMEMBER',
        evidenceRefs: null,
        exactQuote: null,
        cognitionId: 'cognition-1',
      },
      context as never,
    );
    expect(issues).toHaveLength(4);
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
      contractVersion: 14,
      contextText: null,
      contextPackIdentity: null,
      runId: null,
      explanationSummary: null,
    } as const;
    expect(AgentConnectorContextDeliveryResponseSchema.safeParse({ ...base, outcome: 'TIMEOUT' }).success).toBe(true);
    expect(AgentConnectorContextDeliveryResponseSchema.safeParse({ ...base, outcome: 'PREPARED' }).success).toBe(false);
    expect(
      AgentConnectorContextDeliveryResponseSchema.safeParse({
        ...base,
        outcome: 'PREPARED',
        contextText: 'context',
        contextPackIdentity: 'pack',
        runId: 'run',
        explanationSummary: { includedCount: 1, excludedCount: 0, truncated: false, reasonCodes: [] },
      }).success,
    ).toBe(true);
    expect(
      AgentConnectorContextDeliveryResponseSchema.safeParse({
        ...base,
        outcome: 'TIMEOUT',
        contextText: 'context',
        contextPackIdentity: 'pack',
        runId: 'run',
        explanationSummary: { includedCount: 1, excludedCount: 0, truncated: false, reasonCodes: [] },
      }).success,
    ).toBe(false);
  });
});
