import {
  AgentRunStopResponseSchema,
  type AgentRunsResponse,
  AgentRunsResponseSchema,
  type DataUseGrantHistoryResponse,
  DataUseGrantHistoryResponseSchema,
  type DataUseOverview,
  DataUsesCommandResponseSchema,
} from '@sapilume/core/control-center/data-lifecycle-contract';
import { type BrowserSessionTransport, browserSessionTransport } from './transport';

type Dimension<V> = { mode: 'ANY' } | { mode: 'EXACT'; value: V };

function dimension<V>(value: V | undefined): Dimension<V> {
  return value === undefined ? { mode: 'ANY' } : { mode: 'EXACT', value };
}

export class DataLifecycleClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  grantDataUse(useKind: 'CONTEXT_DELIVERY' | 'CONVERSATION_HISTORY_READ', scope: { agentRegistrationId: string }): Promise<readonly DataUseOverview[]>;
  grantDataUse(
    useKind: 'MODEL_PROCESSING',
    scope: {
      processingLocation: 'REMOTE';
      providerId: string;
      profileGeneration: number;
      destinationFingerprint: string;
    } & (
      | {
          modelRole: 'LLM';
          modelPurpose: 'COGNITION_INTERPRETATION' | 'COGNITION_CONSOLIDATION' | 'EVIDENCE_ANSWER';
        }
      | { modelRole: 'EMBEDDING'; modelPurpose: 'EMBEDDING_INDEX' | 'EMBEDDING_QUERY' }
      | { modelRole: 'RERANKER'; modelPurpose: 'RERANK' }
    ),
  ): Promise<readonly DataUseOverview[]>;
  grantDataUse(
    useKind: Exclude<DataUseOverview['useKind'], 'CONTEXT_DELIVERY' | 'CONVERSATION_HISTORY_READ' | 'MODEL_PROCESSING'>,
    scope?: {
      agentRegistrationId?: string | undefined;
    },
  ): Promise<readonly DataUseOverview[]>;
  grantDataUse(
    useKind: DataUseOverview['useKind'],
    scope?: {
      agentRegistrationId?: string | undefined;
      processingLocation?: 'REMOTE' | undefined;
      providerId?: string | undefined;
      profileGeneration?: number | undefined;
      modelRole?: string | undefined;
      modelPurpose?: string | undefined;
      destinationFingerprint?: string | undefined;
    },
  ): Promise<readonly DataUseOverview[]> {
    if ((useKind === 'CONTEXT_DELIVERY' || useKind === 'CONVERSATION_HISTORY_READ') && scope?.agentRegistrationId === undefined) {
      throw new Error('this data use requires one exact Agent registration');
    }
    return this.transport.enqueueCommand(
      'data-use',
      async () =>
        DataUsesCommandResponseSchema.parse(
          await this.transport.command('/api/v1/data-use-grants', {
            useKind,
            agent: dimension(scope?.agentRegistrationId),
            processingLocation: dimension(scope?.processingLocation),
            provider: dimension(scope?.providerId),
            profileGeneration: dimension(scope?.profileGeneration),
            modelRole: dimension(scope?.modelRole),
            modelPurpose: dimension(scope?.modelPurpose),
            destinationFingerprint: dimension(scope?.destinationFingerprint),
          }),
        ).dataUses,
    );
  }

  revokeDataUse(permissionId: string) {
    return this.transport.enqueueCommand(
      'data-use',
      async () => DataUsesCommandResponseSchema.parse(await this.transport.command('/api/v1/data-use-grants/revoke', { permissionId })).dataUses,
    );
  }

  dataUseGrantHistory(cursor?: string, signal?: AbortSignal): Promise<DataUseGrantHistoryResponse> {
    const query = cursor === undefined ? '' : `?cursor=${encodeURIComponent(cursor)}`;
    return this.transport.read(DataUseGrantHistoryResponseSchema, `/api/v1/data-use-grants/history${query}`, undefined, signal);
  }

  agentRuns(signal?: AbortSignal): Promise<AgentRunsResponse> {
    return this.transport.read(AgentRunsResponseSchema, '/api/v1/agent-runs', undefined, signal);
  }

  stopAgentRun(runId: string) {
    return this.transport.enqueueCommand(`agent-run:${runId}`, async () =>
      AgentRunStopResponseSchema.parse(await this.transport.command(`/api/v1/agent-runs/${encodeURIComponent(runId)}/stop`, { confirm: true })),
    );
  }
}

export const dataLifecycleClient = new DataLifecycleClient();
