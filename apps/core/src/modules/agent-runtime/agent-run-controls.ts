import type { ContextExposureRecord, RunCoordinationRecord, RunStopResult, RunSuggestion, RunSuggestionReason } from './agent-runtime-contract.js';
import { AgentRuntimeRunUnknown } from './agent-runtime-errors.js';

export type EndRunCoordinationResult =
  | { readonly outcome: 'ENDED' | 'ALREADY_ENDED'; readonly record: RunCoordinationRecord; readonly changed: boolean }
  | 'RUN_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'COMMAND_CONFLICT';

export type DismissRunSuggestionResult = { readonly record: RunCoordinationRecord; readonly changed: boolean } | 'RUN_NOT_FOUND' | 'RUN_NOT_OPEN';

export interface AgentRunControlsRepository {
  end(input: { readonly runId: string; readonly commandId: string; readonly expectedRevision: number; readonly endedAtMs: number }): EndRunCoordinationResult;
  dismiss(input: { readonly runId: string; readonly reason: RunSuggestionReason }): DismissRunSuggestionResult;
  recordStopResult(runId: string, result: string): boolean;
}

export const RUN_SUGGESTION_REASON_ORDER: readonly RunSuggestionReason[] = [
  'DELIVERY_ACCESS_UNAVAILABLE',
  'CONTEXT_ATTEMPT_FAILED',
  'EVIDENCE_GAP_OR_CONFLICT',
];

export function deriveRunSuggestion(input: {
  readonly run: RunCoordinationRecord;
  readonly latestExposure: ContextExposureRecord | null;
  readonly deliveryAccessAvailable: boolean;
  readonly connectionAvailable: boolean;
  readonly evidenceIssueDetailCode: string | null;
}): RunSuggestion | null {
  if (input.run.state !== 'OPEN' || !input.run.initialContextEligible) return null;
  const dismissed = new Set(input.run.dismissedReasons);
  if (!dismissed.has('DELIVERY_ACCESS_UNAVAILABLE')) {
    if (!input.connectionAvailable) return { reason: 'DELIVERY_ACCESS_UNAVAILABLE', detailCode: 'AGENT_CONNECTION_UNAVAILABLE' };
    if (!input.deliveryAccessAvailable) return { reason: 'DELIVERY_ACCESS_UNAVAILABLE', detailCode: 'CONTEXT_DELIVERY_PERMISSION_MISSING' };
  }
  const latest = input.latestExposure;
  if (
    !dismissed.has('CONTEXT_ATTEMPT_FAILED') &&
    latest?.status === 'SETTLED' &&
    (latest.outcome === 'TIMEOUT' || latest.outcome === 'UNAVAILABLE' || latest.outcome === 'INDEX_STALE')
  ) {
    return { reason: 'CONTEXT_ATTEMPT_FAILED', detailCode: latest.detailCode ?? latest.outcome };
  }
  if (!dismissed.has('EVIDENCE_GAP_OR_CONFLICT') && input.evidenceIssueDetailCode !== null) {
    return { reason: 'EVIDENCE_GAP_OR_CONFLICT', detailCode: input.evidenceIssueDetailCode };
  }
  return null;
}

/** AgentRuntime-owned user controls; no external Agent or model side effects. */
export class AgentRunControls {
  constructor(private readonly repository: AgentRunControlsRepository) {}

  end(input: Parameters<AgentRunControlsRepository['end']>[0]): EndRunCoordinationResult {
    return this.repository.end(input);
  }

  dismiss(input: Parameters<AgentRunControlsRepository['dismiss']>[0]): DismissRunSuggestionResult {
    return this.repository.dismiss(input);
  }

  recordStopResult(runId: string, result: string): boolean {
    return this.repository.recordStopResult(runId, result);
  }

  requestRunStop(runId: string): RunStopResult {
    const result: RunStopResult = {
      outcome: 'UNSUPPORTED_BY_CONNECTOR',
      detail: "This Agent connector observes run boundaries but cannot interrupt active work. Stop it in the Agent's native surface.",
    };
    if (!this.repository.recordStopResult(runId, result.outcome)) throw new AgentRuntimeRunUnknown(runId);
    return result;
  }

  suggestion(input: Parameters<typeof deriveRunSuggestion>[0]): RunSuggestion | null {
    return deriveRunSuggestion(input);
  }
}
