import {
  AgentRunDeleteResponseSchema,
  AgentRunDeletionPreviewResponseSchema,
  AgentRunDetailResponseSchema,
  AgentRunEndCoordinationResponseSchema,
  AgentRunFactsResponseSchema,
  AgentRunFeedbackResponseSchema,
  AgentRunStopResponseSchema,
  AgentRunSuggestionDismissalResponseSchema,
  AgentRunsResponseSchema,
  type AgentRunDeleteResponse,
  type AgentRunDeletionPreviewResponse,
  type AgentRunDetailResponse,
  type AgentRunEndCoordinationResponse,
  type AgentRunFactsResponse,
  type AgentRunFeedbackResponse,
  type AgentRunsResponse,
  type AgentRunSuggestionDismissalResponse,
} from '@sapilume/core/control-center/agent-runtime-contract';
import { type BrowserSessionTransport, browserSessionTransport, queryOf } from './transport';

type RunSuggestionReason = AgentRunSuggestionDismissalResponse['dismissedReasons'][number];

export interface AgentRunListQuery {
  readonly agentRegistrationId?: string;
  readonly state?: 'OPEN' | 'ENDED';
  readonly cursor?: string;
  readonly limit?: number;
}

export class AgentRuntimeClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  listRuns(query: AgentRunListQuery = {}, signal?: AbortSignal): Promise<AgentRunsResponse> {
    return this.transport.read(
      AgentRunsResponseSchema,
      '/api/v1/agent-runs',
      queryOf({
        agentRegistrationId: query.agentRegistrationId,
        state: query.state,
        cursor: query.cursor,
        limit: query.limit,
      }),
      signal,
    );
  }

  inspectRun(runId: string, signal?: AbortSignal): Promise<AgentRunDetailResponse> {
    return this.transport.read(AgentRunDetailResponseSchema, `/api/v1/agent-runs/${encodeURIComponent(runId)}`, undefined, signal);
  }

  listRunFacts(runId: string, cursor: string, signal?: AbortSignal): Promise<AgentRunFactsResponse> {
    return this.transport.read(AgentRunFactsResponseSchema, `/api/v1/agent-runs/${encodeURIComponent(runId)}/facts`, queryOf({ cursor, limit: 50 }), signal);
  }

  recordFeedback(
    runId: string,
    input: { readonly exposureId: string | null; readonly commandId: string; readonly text: string },
  ): Promise<AgentRunFeedbackResponse> {
    return this.transport.enqueueCommand(`agent-run:${runId}`, async () =>
      AgentRunFeedbackResponseSchema.parse(await this.transport.command(`/api/v1/agent-runs/${encodeURIComponent(runId)}/feedback`, input)),
    );
  }

  stopRun(runId: string) {
    return this.transport.enqueueCommand(`agent-run:${runId}`, async () =>
      AgentRunStopResponseSchema.parse(await this.transport.command(`/api/v1/agent-runs/${encodeURIComponent(runId)}/stop`, { confirm: true })),
    );
  }

  endCoordination(runId: string, input: { readonly commandId: string; readonly expectedRevision: number }): Promise<AgentRunEndCoordinationResponse> {
    return this.transport.enqueueCommand(`agent-run:${runId}`, async () =>
      AgentRunEndCoordinationResponseSchema.parse(await this.transport.command(`/api/v1/agent-runs/${encodeURIComponent(runId)}/end-coordination`, input)),
    );
  }

  dismissSuggestion(runId: string, reason: RunSuggestionReason): Promise<AgentRunSuggestionDismissalResponse> {
    return this.transport.enqueueCommand(`agent-run:${runId}`, async () =>
      AgentRunSuggestionDismissalResponseSchema.parse(
        await this.transport.command(`/api/v1/agent-runs/${encodeURIComponent(runId)}/suggestion-dismissals/${encodeURIComponent(reason)}`, undefined, 'PUT'),
      ),
    );
  }

  previewDeletion(runId: string, expectedRunRevision: number): Promise<AgentRunDeletionPreviewResponse> {
    return this.transport.enqueueCommand(`agent-run:${runId}`, async () =>
      AgentRunDeletionPreviewResponseSchema.parse(
        await this.transport.command(`/api/v1/agent-runs/${encodeURIComponent(runId)}/deletion-previews`, { expectedRunRevision }),
      ),
    );
  }

  deleteRun(
    runId: string,
    input: { readonly commandId: string; readonly expectedRunRevision: number; readonly expectedDeletionGeneration: number },
  ): Promise<AgentRunDeleteResponse> {
    return this.transport.enqueueCommand(`agent-run:${runId}`, async () =>
      AgentRunDeleteResponseSchema.parse(await this.transport.command(`/api/v1/agent-runs/${encodeURIComponent(runId)}`, input, 'DELETE')),
    );
  }
}

export const agentRuntimeClient = new AgentRuntimeClient();
