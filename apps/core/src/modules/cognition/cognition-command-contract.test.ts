import { describe, expect, it } from 'vitest';
import { BrowserCognitionCommandRequestSchema } from '../../adapters/loopback-http/control-center-contract.js';
import { CognitionSubmitRequestSchema } from './cognition-contract.js';

type Operation = 'REMEMBER' | 'DISTILL' | 'CORRECT' | 'FORGET' | 'CHANGE_SCOPE';
type Scope = 'PROJECT' | 'PROJECT_AGENT' | 'USER_GLOBAL';

interface IntentCase {
  readonly operation: Operation;
  readonly evidenceRefs?: readonly string[] | null;
  readonly exactQuote?: string | null;
  readonly cognitionId?: string | null;
  readonly requestedScope?: Scope | null;
  readonly scopeAgentRegistrationId?: string | null;
}

function browser(input: IntentCase, confirmed = false): unknown {
  return {
    operation: input.operation,
    commandText: 'command',
    projectId: 'project-1',
    evidenceRefs: input.evidenceRefs ?? null,
    exactQuote: input.exactQuote ?? null,
    cognitionId: input.cognitionId ?? null,
    requestedScope: input.requestedScope ?? null,
    scopeAgentRegistrationId: input.scopeAgentRegistrationId ?? null,
    scopeConfirmation: confirmed ? true : null,
    idempotencyKey: 'key',
  };
}

function domain(input: IntentCase, channel: 'BROWSER' | 'MCP' | 'HOOK'): unknown {
  const targetHint =
    input.cognitionId != null
      ? {
          kind: 'COGNITION_ID',
          cognitionId: input.cognitionId,
          requestedScope: input.requestedScope ?? undefined,
          scopeAgentRegistrationId: input.scopeAgentRegistrationId ?? undefined,
        }
      : input.evidenceRefs != null
        ? { kind: 'EVIDENCE_REFS', evidenceSpanIds: input.evidenceRefs }
        : input.exactQuote != null
          ? { kind: 'EXACT_QUOTE', quote: input.exactQuote }
          : null;
  return {
    kind: input.operation,
    channel,
    commandText: 'command',
    projectId: 'project-1',
    callerIdempotencyKey: 'key',
    agentRegistrationId: channel === 'BROWSER' ? null : 'agent-1',
    targetHint,
  };
}

describe('explicit cognition command acceptance matrix', () => {
  it.each([
    ['remember without a target', { operation: 'REMEMBER' }, true],
    ['remember evidence', { operation: 'REMEMBER', evidenceRefs: ['span-1'] }, true],
    ['remember cannot target cognition', { operation: 'REMEMBER', cognitionId: 'cg-1' }, false],
    ['correct targets cognition', { operation: 'CORRECT', cognitionId: 'cg-1' }, true],
    ['correct requires cognition', { operation: 'CORRECT' }, false],
    ['correct rejects evidence', { operation: 'CORRECT', evidenceRefs: ['span-1'] }, false],
    [
      'scope change accepts project',
      { operation: 'CHANGE_SCOPE', cognitionId: 'cg-1', requestedScope: 'PROJECT' },
      true,
    ],
    ['scope change requires scope', { operation: 'CHANGE_SCOPE', cognitionId: 'cg-1' }, false],
    [
      'project-agent requires registration',
      { operation: 'CHANGE_SCOPE', cognitionId: 'cg-1', requestedScope: 'PROJECT_AGENT' },
      false,
    ],
    [
      'project-agent accepts registration',
      {
        operation: 'CHANGE_SCOPE',
        cognitionId: 'cg-1',
        requestedScope: 'PROJECT_AGENT',
        scopeAgentRegistrationId: 'agent-1',
      },
      true,
    ],
  ] as const)('%s', (_name, input, accepted) => {
    expect(BrowserCognitionCommandRequestSchema.safeParse(browser(input)).success).toBe(accepted);
    expect(CognitionSubmitRequestSchema.safeParse(domain(input, 'MCP')).success).toBe(accepted);
    expect(CognitionSubmitRequestSchema.safeParse(domain(input, 'BROWSER')).success).toBe(accepted);
  });

  it('keeps browser USER_GLOBAL confirmation at the shared semantic boundary', () => {
    const input: IntentCase = {
      operation: 'CHANGE_SCOPE',
      cognitionId: 'cg-1',
      requestedScope: 'USER_GLOBAL',
    };
    expect(BrowserCognitionCommandRequestSchema.safeParse(browser(input)).success).toBe(false);
    expect(BrowserCognitionCommandRequestSchema.safeParse(browser(input, true)).success).toBe(true);
  });

  it.each(['REMEMBER', 'DISTILL'] as const)('accepts the Hook %s intent through Domain', (operation) => {
    expect(CognitionSubmitRequestSchema.safeParse(domain({ operation }, 'HOOK')).success).toBe(true);
  });
});
