import type { RunCoordinationRecord, RunFactLinkRecord } from './agent-runtime-contract.js';

export type RunFeedbackTarget = 'VALID' | 'RUN_NOT_FOUND' | 'TARGET_MISMATCH';
export type RunFeedbackLinkResult = { readonly record: RunCoordinationRecord; readonly changed: boolean } | 'RUN_NOT_FOUND' | 'TARGET_MISMATCH' | 'CONFLICT';

export interface AgentRunFeedbackRepository {
  target(runId: string, exposureId: string | null): RunFeedbackTarget;
  findLinks(commandId: string): readonly RunFactLinkRecord[];
  linkedRunsForSource(sourceId: string): readonly { readonly runId: string; readonly exposureId: string | null }[];
  link(input: {
    readonly runId: string;
    readonly exposureId: string | null;
    readonly commandId: string;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly evidenceSpanId: string;
  }): RunFeedbackLinkResult;
}

/** AgentRuntime-owned feedback target validation and Run fact linking. */
export class AgentRunFeedback {
  constructor(private readonly repository: AgentRunFeedbackRepository) {}

  target(runId: string, exposureId: string | null): RunFeedbackTarget {
    return this.repository.target(runId, exposureId);
  }

  findLinks(commandId: string): readonly RunFactLinkRecord[] {
    return this.repository.findLinks(commandId);
  }

  linkedRunsForSource(sourceId: string): readonly { readonly runId: string; readonly exposureId: string | null }[] {
    return this.repository.linkedRunsForSource(sourceId);
  }

  link(input: Parameters<AgentRunFeedbackRepository['link']>[0]): RunFeedbackLinkResult {
    return this.repository.link(input);
  }
}
