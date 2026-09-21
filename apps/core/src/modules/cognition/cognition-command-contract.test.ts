import { describe, expect, it } from 'vitest';
import { BrowserCognitionCommandRequestSchema } from '../../adapters/loopback-http/contracts/workshop.js';
import { CognitionSubmitRequestSchema } from './cognition-contract.js';

type Operation = 'REMEMBER' | 'DISTILL' | 'CORRECT' | 'FORGET';

interface IntentCase {
  readonly operation: Operation;
  readonly evidenceRefs?: readonly string[] | null;
  readonly exactQuote?: string | null;
  readonly cognitionId?: string | null;
  readonly expectedRevisionId?: string | null;
  readonly modelPurpose?: 'COGNITION_INTERPRETATION' | 'COGNITION_CONSOLIDATION' | 'JUDGMENT_STANDARD_EXTRACTION';
}

function browser(input: IntentCase): unknown {
  return {
    operation: input.operation,
    commandText: 'command',
    evidenceRefs: input.evidenceRefs ?? null,
    exactQuote: input.exactQuote ?? null,
    cognitionId: input.cognitionId ?? null,
    expectedRevisionId: input.expectedRevisionId ?? null,
    ...(input.modelPurpose === undefined ? {} : { modelPurpose: input.modelPurpose }),
    idempotencyKey: 'key',
  };
}

function domain(input: IntentCase, channel: 'BROWSER' | 'MCP' | 'HOOK'): unknown {
  const targetHint =
    input.cognitionId != null
      ? {
          kind: 'COGNITION_ID',
          cognitionId: input.cognitionId,
          ...(input.expectedRevisionId == null ? {} : { expectedRevisionId: input.expectedRevisionId }),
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
    callerIdempotencyKey: 'key',
    agentRegistrationId: channel === 'BROWSER' ? null : 'agent-1',
    targetHint,
    ...(input.modelPurpose === undefined ? {} : { modelPurpose: input.modelPurpose }),
  };
}

describe('global explicit Cognition command acceptance matrix', () => {
  it.each([
    ['remember without a target', { operation: 'REMEMBER' }, true],
    ['remember evidence', { operation: 'REMEMBER', evidenceRefs: ['span-1'] }, true],
    ['distill exact quote', { operation: 'DISTILL', exactQuote: 'quoted evidence' }, true],
    ['remember cannot target cognition', { operation: 'REMEMBER', cognitionId: 'cg-1' }, false],
    ['correct targets cognition', { operation: 'CORRECT', cognitionId: 'cg-1' }, true],
    [
      'forget targets an exact current head',
      {
        operation: 'FORGET',
        cognitionId: 'cg-1',
        expectedRevisionId: 'revision-1',
      },
      true,
    ],
    ['correct requires cognition', { operation: 'CORRECT' }, false],
    ['correct rejects evidence', { operation: 'CORRECT', evidenceRefs: ['span-1'] }, false],
  ] as const)('%s', (_name, input, accepted) => {
    expect(BrowserCognitionCommandRequestSchema.safeParse(browser(input)).success).toBe(accepted);
    expect(CognitionSubmitRequestSchema.safeParse(domain(input, 'MCP')).success).toBe(accepted);
    expect(CognitionSubmitRequestSchema.safeParse(domain(input, 'BROWSER')).success).toBe(accepted);
  });

  it.each(['REMEMBER', 'DISTILL'] as const)('accepts the Hook %s intent', (operation) => {
    expect(CognitionSubmitRequestSchema.safeParse(domain({ operation }, 'HOOK')).success).toBe(true);
  });

  it('rejects two browser target hints before the Domain union is constructed', () => {
    expect(
      BrowserCognitionCommandRequestSchema.safeParse(
        browser({
          operation: 'REMEMBER',
          evidenceRefs: ['span-1'],
          exactQuote: 'quoted evidence',
        }),
      ).success,
    ).toBe(false);
  });

  it('accepts extraction only for browser DISTILL with exact evidence refs', () => {
    const exact = { operation: 'DISTILL' as const, evidenceRefs: ['span-1'], modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION' as const };
    expect(BrowserCognitionCommandRequestSchema.safeParse(browser(exact)).success).toBe(true);
    expect(CognitionSubmitRequestSchema.safeParse(domain(exact, 'BROWSER')).success).toBe(true);
    expect(CognitionSubmitRequestSchema.safeParse(domain(exact, 'MCP')).success).toBe(false);
    expect(
      BrowserCognitionCommandRequestSchema.safeParse(browser({ operation: 'REMEMBER', evidenceRefs: ['span-1'], modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION' }))
        .success,
    ).toBe(false);
    expect(
      BrowserCognitionCommandRequestSchema.safeParse(browser({ operation: 'DISTILL', exactQuote: 'quote', modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION' }))
        .success,
    ).toBe(false);
  });

  it('strictly rejects every legacy Project/scope field at both wires', () => {
    const current = browser({ operation: 'REMEMBER' }) as Record<string, unknown>;
    expect(BrowserCognitionCommandRequestSchema.safeParse({ ...current, projectId: 'legacy' }).success).toBe(false);
    expect(BrowserCognitionCommandRequestSchema.safeParse({ ...current, requestedScope: 'PROJECT' }).success).toBe(false);
    const request = domain({ operation: 'REMEMBER' }, 'MCP') as Record<string, unknown>;
    expect(CognitionSubmitRequestSchema.safeParse({ ...request, projectId: 'legacy' }).success).toBe(false);
  });
});
