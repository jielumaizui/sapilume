import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentSessionStore, GatewayDataLifecyclePort } from './gateway-ports.js';
import type { AgentProviderRegistry } from './agent-provider-registry.js';

export interface LocalAgentGatewayDependencies {
  readonly userControl: UserControl;
  readonly providers: AgentProviderRegistry;
  readonly sessions: AgentSessionStore;
  readonly sourceEvidence: SourceEvidence;
  readonly agentRuntime: AgentRuntime;
  readonly dataLifecycle: GatewayDataLifecyclePort;
  readonly claimLeaseMs: number;
  readonly database: SqliteDatabase;
  readonly countOpenConnectorGaps: (objectKeys: readonly string[]) => number;
  readonly conversationCommitHook?:
    | ((input: {
        readonly eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
        readonly agentRegistrationId: string;
        readonly connectorInstallationId: string;
        readonly nativeSessionId: string;
        readonly nativeTurnId: string;
        readonly eventIdentityKey: string;
        readonly promptText: string | null;
      }) => void)
    | undefined;
}
