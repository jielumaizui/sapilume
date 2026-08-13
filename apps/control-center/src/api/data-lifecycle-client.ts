import {
  AgentRunsResponseSchema,
  AgentRunStopResponseSchema,
  DataUsesCommandResponseSchema,
  type AgentRunsResponse,
  type DataUseOverview,
} from '@sapilume/core/control-center/data-lifecycle-contract';
import { BrowserSessionTransport, browserSessionTransport } from './transport';

type Dimension<V> = { mode: 'ANY' } | { mode: 'EXACT'; value: V };

function dimension<V>(value: V | undefined): Dimension<V> {
  return value === undefined ? { mode: 'ANY' } : { mode: 'EXACT', value };
}

export class DataLifecycleClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  grantDataUse(
    useKind: 'CONTEXT_DELIVERY',
    scope: { agentRegistrationId: string },
  ): Promise<readonly DataUseOverview[]>;
  grantDataUse(
    useKind: Exclude<DataUseOverview['useKind'], 'CONTEXT_DELIVERY'>,
    scope?: {
      agentRegistrationId?: string | undefined;
      processingLocation?: 'LOCAL' | 'REMOTE' | undefined;
      providerId?: string | undefined;
      profileGeneration?: number | undefined;
    },
  ): Promise<readonly DataUseOverview[]>;
  grantDataUse(
    useKind: DataUseOverview['useKind'],
    scope?: {
      agentRegistrationId?: string | undefined;
      processingLocation?: 'LOCAL' | 'REMOTE' | undefined;
      providerId?: string | undefined;
      profileGeneration?: number | undefined;
    },
  ): Promise<readonly DataUseOverview[]> {
    if (useKind === 'CONTEXT_DELIVERY' && scope?.agentRegistrationId === undefined) {
      throw new Error('context delivery requires one receiving Agent registration');
    }
    return this.transport.enqueueCommand(
      'data-use',
      async () => DataUsesCommandResponseSchema.parse(
        await this.transport.command('/api/v1/data-use-grants', {
          useKind,
          agent: dimension(scope?.agentRegistrationId),
          processingLocation: dimension(scope?.processingLocation),
          provider: dimension(scope?.providerId),
          profileGeneration: dimension(scope?.profileGeneration),
        }),
      ).dataUses,
    );
  }

  revokeDataUse(permissionId: string) {
    return this.transport.enqueueCommand('data-use', async () =>
      DataUsesCommandResponseSchema.parse(
        await this.transport.command('/api/v1/data-use-grants/revoke', { permissionId }),
      ).dataUses,
    );
  }

  agentRuns(signal?: AbortSignal): Promise<AgentRunsResponse> {
    return this.transport.read(AgentRunsResponseSchema, '/api/v1/agent-runs', undefined, signal);
  }

  stopAgentRun(runId: string) {
    return this.transport.enqueueCommand(`agent-run:${runId}`, async () =>
      AgentRunStopResponseSchema.parse(
        await this.transport.command(
          `/api/v1/agent-runs/${encodeURIComponent(runId)}/stop`,
          { confirm: true },
        ),
      ),
    );
  }
}

export const dataLifecycleClient = new DataLifecycleClient();
