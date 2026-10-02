import { randomUUID } from 'node:crypto';
import type { ModelAttemptObserver, ModelAttemptProfileIdentity } from '../cognition/cognition-model-port.js';

export interface ContextModelCallStore {
  modelCallSent(input: {
    readonly factId: string;
    readonly subjectKind: 'EXPOSURE' | 'QUALIFICATION';
    readonly subjectId: string;
    readonly callKind: 'QUERY_INTERPRETATION' | 'QUERY_EMBEDDING' | 'RERANK' | 'EVIDENCE_QA' | 'QA_QUALIFICATION';
    readonly ordinal: number;
    readonly profile: ModelAttemptProfileIdentity;
    readonly sentAtMs: number;
    readonly expiresAtMs: number;
  }): void;
  modelCallSettled(input: {
    readonly factId: string;
    readonly state: 'COMPLETED' | 'FAILED';
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly latencyMs: number;
    readonly errorCode: string | null;
    readonly settledAtMs: number;
  }): void;
}

export function contextModelCallObserver(
  repository: ContextModelCallStore,
  subject: { readonly kind: 'EXPOSURE' | 'QUALIFICATION'; readonly id: string; readonly expiresAtMs: number },
  callKind: 'QUERY_INTERPRETATION' | 'QUERY_EMBEDDING' | 'RERANK' | 'EVIDENCE_QA' | 'QA_QUALIFICATION',
): ModelAttemptObserver {
  let profile: ModelAttemptProfileIdentity | null = null;
  let pendingFactId: string | null = null;
  let ordinal = 0;
  return {
    bindProfile: (identity) => {
      profile = identity;
    },
    beforeSend: () => {
      if (profile === null || pendingFactId !== null) throw new Error('CONTEXT_MODEL_ATTEMPT_UNBOUND');
      const factId = randomUUID();
      repository.modelCallSent({
        factId,
        subjectKind: subject.kind,
        subjectId: subject.id,
        callKind,
        ordinal: ordinal + 1,
        profile,
        sentAtMs: Date.now(),
        expiresAtMs: subject.expiresAtMs,
      });
      ordinal += 1;
      pendingFactId = factId;
    },
    settle: (result) => {
      if (pendingFactId === null) throw new Error('CONTEXT_MODEL_ATTEMPT_NOT_SENT');
      repository.modelCallSettled({ factId: pendingFactId, ...result, settledAtMs: Date.now() });
      pendingFactId = null;
    },
  };
}
