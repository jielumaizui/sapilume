import type { NativeCapabilityCommands } from '../application/native-capability-commands.js';
import { detectExplicitCognitionIntent } from '../application/explicit-intent.js';
import { config } from '../config.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { AgentProviderRegistry } from '../gateway/local-agent-gateway/agent-provider-registry.js';
import type { InMemoryAgentSessionStore } from '../gateway/local-agent-gateway/agent-session-store.js';
import { LocalAgentGateway } from '../gateway/local-agent-gateway/local-agent-gateway.js';
import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { Cognition } from '../modules/cognition/cognition.js';
import { COGNITION_COMMAND_TEXT_MAX_CHARS } from '../modules/cognition/cognition-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { SUPPORTED_AGENT_CATALOG } from '../modules/user-control/agent-catalog.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { NeedsAttention } from '../support/needs-attention.js';
import type { buildAgentAdapterStack } from './agent-adapter-stack.js';

export function buildAgentGateway(input: {
  readonly database: SqliteDatabase;
  readonly agentCatalog: typeof SUPPORTED_AGENT_CATALOG;
  readonly adapters: ReturnType<typeof buildAgentAdapterStack>;
  readonly sessions: InMemoryAgentSessionStore;
  readonly userControl: UserControl;
  readonly sourceEvidence: SourceEvidence;
  readonly dataLifecycle: DataLifecycle;
  readonly needsAttention: NeedsAttention;
  readonly agentRuntime: AgentRuntime;
  readonly cognition: Cognition;
  readonly nativeCapabilities: NativeCapabilityCommands;
}): LocalAgentGateway {
  const { workBuddyAdapter, codexAdapter, claudeCodeAdapter, openCodeAdapter, hermesAdapter, clineAdapter, openClawAdapter } = input.adapters;
  return new LocalAgentGateway({
    userControl: input.userControl,
    providers: new AgentProviderRegistry(
      [
        ...(process.platform === 'darwin' || process.platform === 'win32' ? [workBuddyAdapter] : []),
        codexAdapter,
        claudeCodeAdapter,
        openCodeAdapter,
        hermesAdapter,
        clineAdapter,
        openClawAdapter,
      ],
      input.agentCatalog,
    ),
    sessions: input.sessions,
    sourceEvidence: input.sourceEvidence,
    dataLifecycle: input.dataLifecycle,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    countOpenConnectorGaps: (objectKeys) => input.needsAttention.countOpen('CONNECTOR_GAP', objectKeys),
    agentRuntime: input.agentRuntime,
    database: input.database,
    conversationCommitHook: (event) => {
      input.nativeCapabilities.requests.wake();
      input.cognition.noteStreamEventCommitted(event);
      if (event.promptText === null) return;
      const intent = detectExplicitCognitionIntent(event.promptText);
      if (intent === null) return;
      const cut = input.sourceEvidence.connectorCapture.acceptedHookConversationCut({ ...event, connectorTurnId: event.eventIdentityKey });
      input.cognition.submit({
        kind: intent.kind,
        channel: 'HOOK',
        commandText: event.promptText.slice(0, COGNITION_COMMAND_TEXT_MAX_CHARS),
        callerIdempotencyKey: `hook-intent ${event.eventIdentityKey}`,
        agentRegistrationId: event.agentRegistrationId,
        targetHint: cut === null ? null : { kind: 'HOOK_CONVERSATION_CUT', cut },
      });
    },
  });
}
