import { createHash, randomUUID } from 'node:crypto';
import {
  DEFAULT_DECISION_SUPPORT_ENVELOPE_SCOPE,
  DecisionSupportAutomationEnvelopeSchema,
  DecisionSupportEnvelopeScopeSchema,
  type DecisionSupportAutomationEnvelope,
  type DecisionSupportEnvelopeScope,
} from './decision-support-envelope-contract.js';

export function decisionSupportEnvelopeDigest(scope: DecisionSupportEnvelopeScope): string {
  const payload = DecisionSupportEnvelopeScopeSchema.parse({
    maxCadence: scope.maxCadence,
    maxExpressionDepth: scope.maxExpressionDepth,
    allowAutoActivationWithinEnvelope: scope.allowAutoActivationWithinEnvelope,
    interventionBudgetRevisionRef: scope.interventionBudgetRevisionRef,
  });
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export interface DecisionSupportEnvelopeRepository {
  current(userId: string): DecisionSupportAutomationEnvelope | null;
  insert(envelope: DecisionSupportAutomationEnvelope): void;
  revoke(envelopeId: string, nowMs: number): boolean;
}

export class DecisionSupportEnvelopeConflict extends Error {
  readonly code = 'DECISION_SUPPORT_ENVELOPE_CONFLICT';
}

/** UserControl owns each exact, immutable approval; absence is a conservative envelope. */
export class DecisionSupportEnvelope {
  constructor(
    private readonly repository: DecisionSupportEnvelopeRepository,
    private readonly userId: string,
  ) {}

  current(): DecisionSupportAutomationEnvelope | null {
    const row = this.repository.current(this.userId);
    if (row === null) return null;
    const parsed = DecisionSupportAutomationEnvelopeSchema.safeParse(row);
    if (!parsed.success || parsed.data.approvedPayloadDigest !== decisionSupportEnvelopeDigest(parsed.data)) throw new DecisionSupportEnvelopeConflict();
    return parsed.data;
  }

  effectiveScope(): DecisionSupportEnvelopeScope {
    const current = this.current();
    return current === null || current.revokedAtMs !== null ? DEFAULT_DECISION_SUPPORT_ENVELOPE_SCOPE : current;
  }

  approve(input: {
    readonly scope: DecisionSupportEnvelopeScope;
    readonly commandId: string;
    readonly evidenceSpanId: string;
    readonly expectedGeneration: number;
    readonly nowMs: number;
  }): DecisionSupportAutomationEnvelope {
    const scope = DecisionSupportEnvelopeScopeSchema.parse(input.scope);
    const current = this.current();
    if ((current?.generation ?? 0) !== input.expectedGeneration) throw new DecisionSupportEnvelopeConflict();
    if (current !== null && current.revokedAtMs === null && !this.repository.revoke(current.envelopeId, input.nowMs))
      throw new DecisionSupportEnvelopeConflict();
    const next = DecisionSupportAutomationEnvelopeSchema.parse({
      ...scope,
      envelopeId: randomUUID(),
      userId: this.userId,
      generation: input.expectedGeneration + 1,
      approvedPayloadDigest: decisionSupportEnvelopeDigest(scope),
      explicitUserApprovalEvidenceRef: input.evidenceSpanId,
      approvalCommandId: input.commandId,
      approvedAtMs: input.nowMs,
      revokedAtMs: null,
    });
    this.repository.insert(next);
    return next;
  }

  revoke(expectedGeneration: number, nowMs: number): DecisionSupportAutomationEnvelope {
    const current = this.current();
    if (current === null || current.generation !== expectedGeneration || current.revokedAtMs !== null || !this.repository.revoke(current.envelopeId, nowMs))
      throw new DecisionSupportEnvelopeConflict();
    return { ...current, revokedAtMs: nowMs };
  }
}
