import { createWorkBuddyHistoryIntegration } from '../adapters/workbuddy/workbuddy-history-integration.js';
import type { WorkBuddyHistorySource } from '../adapters/workbuddy/workbuddy-history.js';
import type { CliProcessRunner } from '../adapters/agent-connector/cli-process-runner.js';
import type { ClaudeCodeHistorySource } from '../adapters/claude-code/claude-code-conversation-history-reader.js';
import { createClaudeCodeHistoryIntegration } from '../adapters/claude-code/claude-code-history-integration.js';
import type { ClineHistorySource } from '../adapters/cline/cline-conversation-history-reader.js';
import { createClineHistoryIntegration } from '../adapters/cline/cline-history-integration.js';
import type { CodexHistorySource } from '../adapters/codex/codex-conversation-history-reader.js';
import { createCodexHistoryIntegration } from '../adapters/codex/codex-history-integration.js';
import type { HermesHistorySource } from '../adapters/hermes/hermes-conversation-history-reader.js';
import { createHermesHistoryIntegration } from '../adapters/hermes/hermes-history-integration.js';
import type { OpenClawHistorySource } from '../adapters/openclaw/openclaw-conversation-history-reader.js';
import { createOpenClawHistoryIntegration } from '../adapters/openclaw/openclaw-history-integration.js';
import type { OpenCodeHistorySource } from '../adapters/opencode/opencode-conversation-history-reader.js';
import { createOpenCodeHistoryIntegration } from '../adapters/opencode/opencode-history-integration.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { ConversationHistoryPorts, ConversationHistoryReader } from '../modules/source-evidence/source-conversation-history-contract.js';
import { ConversationHistoryRegistrationInvalid } from '../modules/source-evidence/source-conversation-history-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { UserControl } from '../modules/user-control/user-control.js';

export interface AgentConversationHistoryIntegration {
  readonly agentType: string;
  readonly reader: ConversationHistoryReader;
  discoverSessions(input: {
    readonly agentRegistrationId: string;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
  }): Promise<{ readonly discoveredSessionCount: number; readonly readerDriftSessionCount: number }>;
  observeSession(input: { readonly agentRegistrationId: string; readonly connectorInstallationId: string; readonly nativeSessionId: string }): void;
}

export interface ConversationHistoryDiscovery {
  discoverSessions(input: {
    readonly agentRegistrationId: string;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
  }): Promise<{ readonly discoveredSessionCount: number; readonly readerDriftSessionCount: number }>;
}

function registrationFor(
  userControl: UserControl,
  agentRegistrationId: string,
): {
  readonly agentType: string;
  readonly connectorInstallationId: string | null;
} | null {
  const connection = userControl.getAgentConnection(agentRegistrationId);
  if (connection === null) return null;
  return {
    agentType: connection.agentType,
    connectorInstallationId: userControl.getActiveLocalAgentBinding(agentRegistrationId)?.agentInstallationId ?? null,
  };
}

/** The registered native-history integrations and their single routing port. */
export interface ConversationHistoryStack {
  readonly workBuddy: AgentConversationHistoryIntegration;
  readonly codex: AgentConversationHistoryIntegration;
  readonly claudeCode: AgentConversationHistoryIntegration;
  readonly openCode: AgentConversationHistoryIntegration;
  readonly hermes: AgentConversationHistoryIntegration;
  readonly cline: AgentConversationHistoryIntegration;
  readonly openClaw: AgentConversationHistoryIntegration;
  readonly discovery: ConversationHistoryDiscovery;
}

export function buildConversationHistoryStack(input: {
  readonly sourceEvidence: SourceEvidence;
  readonly userControl: UserControl;
  readonly dataLifecycle: DataLifecycle;
  readonly additionalReaders: readonly ConversationHistoryReader[];
  readonly processes?: CliProcessRunner | undefined;
  readonly readerCancellationSettlementMs?: number | undefined;
  readonly workBuddyHistorySource?: WorkBuddyHistorySource | undefined;
  readonly workBuddyProfileRoot?: string | undefined;
  readonly codexHistorySource?: CodexHistorySource | undefined;
  readonly claudeCodeHistorySource?: ClaudeCodeHistorySource | undefined;
  readonly openCodeHistorySource?: OpenCodeHistorySource | undefined;
  readonly hermesHistorySource?: HermesHistorySource | undefined;
  readonly clineHistorySource?: ClineHistorySource | undefined;
  readonly openClawHistorySource?: OpenClawHistorySource | undefined;
  readonly drain: ConversationHistoryPorts['drain'];
  readonly retryPolicy: ConversationHistoryPorts['retryPolicy'];
  readonly claimLeaseMs: number;
  readonly inboxLimits: ConversationHistoryPorts['inboxLimits'];
  readonly onTerminalFailure: NonNullable<ConversationHistoryPorts['onTerminalFailure']>;
}): ConversationHistoryStack {
  const workBuddy = createWorkBuddyHistoryIntegration({
    history: input.sourceEvidence.conversationHistory,
    userId: () => input.userControl.getState().userId,
    source: input.workBuddyHistorySource,
    profileRoot: input.workBuddyProfileRoot,
    registration: (id) => registrationFor(input.userControl, id),
  });
  const codex = createCodexHistoryIntegration({
    history: input.sourceEvidence.conversationHistory,
    userId: () => input.userControl.getState().userId,
    source: input.codexHistorySource,
    registration: (agentRegistrationId) => registrationFor(input.userControl, agentRegistrationId),
  });
  const claudeCode = createClaudeCodeHistoryIntegration({
    history: input.sourceEvidence.conversationHistory,
    userId: () => input.userControl.getState().userId,
    source: input.claudeCodeHistorySource,
    registration: (agentRegistrationId) => registrationFor(input.userControl, agentRegistrationId),
  });
  const openCode = createOpenCodeHistoryIntegration({
    readerCancellationSettlementMs: input.readerCancellationSettlementMs,
    processes: input.processes,
    history: input.sourceEvidence.conversationHistory,
    userId: () => input.userControl.getState().userId,
    source: input.openCodeHistorySource,
    registration: (agentRegistrationId) => registrationFor(input.userControl, agentRegistrationId),
  });
  const hermes = createHermesHistoryIntegration({
    readerCancellationSettlementMs: input.readerCancellationSettlementMs,
    processes: input.processes,
    history: input.sourceEvidence.conversationHistory,
    userId: () => input.userControl.getState().userId,
    source: input.hermesHistorySource,
    registration: (agentRegistrationId) => registrationFor(input.userControl, agentRegistrationId),
  });
  const cline = createClineHistoryIntegration({
    history: input.sourceEvidence.conversationHistory,
    userId: () => input.userControl.getState().userId,
    source: input.clineHistorySource,
    registration: (agentRegistrationId) => registrationFor(input.userControl, agentRegistrationId),
  });
  const openClaw = createOpenClawHistoryIntegration({
    history: input.sourceEvidence.conversationHistory,
    userId: () => input.userControl.getState().userId,
    source: input.openClawHistorySource,
    registration: (agentRegistrationId) => registrationFor(input.userControl, agentRegistrationId),
  });
  const integrations = new Map<string, AgentConversationHistoryIntegration>([
    [workBuddy.agentType, workBuddy],
    [codex.agentType, codex],
    [claudeCode.agentType, claudeCode],
    [openCode.agentType, openCode],
    [hermes.agentType, hermes],
    [cline.agentType, cline],
    [openClaw.agentType, openClaw],
  ]);
  const readers = new Map<string, ConversationHistoryReader>();
  for (const reader of [
    workBuddy.reader,
    codex.reader,
    claudeCode.reader,
    openCode.reader,
    hermes.reader,
    cline.reader,
    openClaw.reader,
    ...input.additionalReaders,
  ]) {
    const key = `${reader.readerId}@${reader.readerVersion}`;
    if (readers.has(key)) throw new Error(`duplicate ConversationHistoryReader: ${key}`);
    readers.set(key, reader);
  }
  input.sourceEvidence.conversationHistory.attach({
    readerCancellationSettlementMs: input.readerCancellationSettlementMs,
    readerFor: (readerId, readerVersion) => readers.get(`${readerId}@${readerVersion}`) ?? null,
    historyReadGrant: ({ userId, agentRegistrationId }) => {
      const eligibility = input.dataLifecycle.checkEligibility({
        useKind: 'CONVERSATION_HISTORY_READ',
        userId,
        scope: exactDataUseScope({ agent: agentRegistrationId }),
      });
      if (eligibility.matchedGrants.length !== 1) return null;
      const grant = eligibility.matchedGrants[0]!;
      return { permissionId: grant.permissionId, generation: grant.generation };
    },
    eligibility: {
      check: ({ userId, permissionId }) => {
        const grant = input.dataLifecycle.dataUseGrant(permissionId);
        return {
          granted: grant !== null && grant.userId === userId && grant.state === 'granted',
          generation: grant?.generation ?? null,
        };
      },
    },
    drain: input.drain,
    retryPolicy: input.retryPolicy,
    claimLeaseMs: input.claimLeaseMs,
    previewTtlMs: 10 * 60 * 1000,
    importDeadlineMs: 5 * 60 * 1000,
    inboxLimits: input.inboxLimits,
    onTerminalFailure: input.onTerminalFailure,
  });
  const discovery: ConversationHistoryDiscovery = {
    discoverSessions: async (request) => {
      const connection = input.userControl.getAgentConnection(request.agentRegistrationId);
      const integration = connection === null ? null : (integrations.get(connection.agentType) ?? null);
      if (integration === null) throw new ConversationHistoryRegistrationInvalid();
      return integration.discoverSessions(request);
    },
  };
  return { workBuddy, codex, claudeCode, openCode, hermes, cline, openClaw, discovery };
}
