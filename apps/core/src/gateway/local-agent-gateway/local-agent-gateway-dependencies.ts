import type { SupportedAgentType } from '../../modules/user-control/user-control-contract.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { SourceIngestion } from '../../application/source-ingestion.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import type { AgentSessionStore, GatewayDataLifecyclePort } from './gateway-ports.js';
import type { CodexProbes, ConnectorInboxStore } from './local-agent-gateway-contract.js';

export interface LocalAgentGatewayDependencies {
  readonly userControl: UserControl;
  readonly probes: Partial<Record<SupportedAgentType, CodexProbes>>;
  readonly sessions: AgentSessionStore;
  readonly credentials: SecureCredentialStore;
  readonly bindingCredentialAccount: (agentType: SupportedAgentType) => string;
  readonly inbox: ConnectorInboxStore;
  readonly sourceEvidence: SourceEvidence;
  readonly sourceIngestion: SourceIngestion;
  readonly turns: ConnectorTurns;
  readonly agentRuntime: AgentRuntime;
  readonly dataLifecycle: GatewayDataLifecyclePort;
  readonly limits: {
    readonly inboxMaxPendingEvents: number;
    readonly inboxMaxPendingPayloadBytes: number;
  };
  readonly claimLeaseMs: number;
  readonly database: SqliteDatabase;
  readonly conversationCommitHook?:
    | ((input: {
        readonly eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
        readonly agentRegistrationId: string;
        readonly connectorInstallationId: string;
        readonly nativeSessionId: string;
        readonly projectId: string;
        readonly eventIdentityKey: string;
        readonly promptText: string | null;
      }) => void)
    | undefined;
}
