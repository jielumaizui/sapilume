import {
  AgentRunsResponseSchema,
  AgentRunStopResponseSchema,
  DataUsesCommandResponseSchema,
  type AgentRunsResponse,
  type DataUseOverview,
} from '@sapilume/core/control-center/data-lifecycle-contract';
import { BrowserSessionTransport, browserSessionTransport } from './transport';

export class DataLifecycleClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  grantDataUse(
    useKind: DataUseOverview['useKind'],
    scope?: {
      projectId?: string | undefined;
      processingLocation?: 'LOCAL' | 'REMOTE' | undefined;
      providerId?: string | undefined;
      profileGeneration?: number | undefined;
    },
  ) {
    return this.transport.enqueueCommand(async () =>
      DataUsesCommandResponseSchema.parse(
        await this.transport.command('/api/v1/data-use-grants', {
          useKind,
          projectId: scope?.projectId ?? null,
          agentRegistrationId: null,
          processingLocation: scope?.processingLocation ?? null,
          providerId: scope?.providerId ?? null,
          profileGeneration: scope?.profileGeneration ?? null,
        }),
      ).dataUses,
    );
  }

  revokeDataUse(permissionId: string) {
    return this.transport.enqueueCommand(async () =>
      DataUsesCommandResponseSchema.parse(
        await this.transport.command('/api/v1/data-use-grants/revoke', { permissionId }),
      ).dataUses,
    );
  }

  agentRuns(projectId: string, signal?: AbortSignal): Promise<AgentRunsResponse> {
    return this.transport.read(AgentRunsResponseSchema, '/api/v1/agent-runs', { projectId }, signal);
  }

  stopAgentRun(runId: string, projectId: string) {
    return this.transport.enqueueCommand(async () =>
      AgentRunStopResponseSchema.parse(
        await this.transport.command(
          `/api/v1/agent-runs/${encodeURIComponent(runId)}/stop`,
          { projectId },
        ),
      ),
    );
  }
}

export const dataLifecycleClient = new DataLifecycleClient();
