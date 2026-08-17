import { agentBindingCredentialAccount } from '@sapilume/contracts/credential-account';
import { join } from 'node:path';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { CodexAgentAdapter } from '../adapters/codex/codex-agent-adapter.js';
import type { CodexInstallationProbe, CodexPluginProbe } from '../adapters/codex/codex-observation.js';
import { FileCodexPluginProbe } from '../adapters/codex/codex-plugin-probe.js';
import { PosixCodexProbe } from '../adapters/codex/platform/posix-codex-probe.js';
import { WindowsCodexProbe } from '../adapters/codex/platform/windows-codex-probe.js';
import { ClaudeCodeAgentAdapter } from '../adapters/claude-code/claude-code-agent-adapter.js';
import type { ClaudeCodeHookProbe, ClaudeCodeInstallationProbe } from '../adapters/claude-code/claude-code-observation.js';
import { FileClaudeCodeHookProbe } from '../adapters/claude-code/claude-code-hook-probe.js';
import { ClaudeCodeInstallationProbe as NativeClaudeCodeInstallationProbe } from '../adapters/claude-code/platform/claude-code-probe.js';
import { OpenCodeAgentAdapter } from '../adapters/opencode/opencode-agent-adapter.js';
import type { OpenCodeInstallationProbe, OpenCodePluginProbe } from '../adapters/opencode/opencode-observation.js';
import { FileOpenCodePluginProbe } from '../adapters/opencode/opencode-plugin-probe.js';
import { OpenCodeInstallationProbe as NativeOpenCodeInstallationProbe } from '../adapters/opencode/platform/opencode-probe.js';
import { defaultOpenCodePluginDir } from '../adapters/opencode/opencode-paths.js';
import { openCodeInstallationIdForDataDir } from '../adapters/opencode/opencode-plugin-definition.js';
import { config } from '../config.js';
import { InMemoryAgentSessionStore } from '../gateway/local-agent-gateway/agent-session-store.js';
import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { CLAUDE_CODE_AGENT_TYPE, CODEX_AGENT_TYPE, OPENCODE_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { defaultClaudeCodeBridgeMainPath, defaultCodexBridgeMainPath, defaultOpenCodeBridgePluginPath } from './paths.js';
import type { ConversationHistoryStack } from './source-conversation-history-stack.js';

export interface AgentAdapterStackDeps {
  readonly database: SqliteDatabase;
  readonly requestedDataDir: string;
  readonly credentials: SecureCredentialStore;
  readonly userControl: UserControl;
  readonly sessions: InMemoryAgentSessionStore;
  readonly history: ConversationHistoryStack;
  readonly sourceEvidence: SourceEvidence;
  readonly agentRuntime: AgentRuntime;
  readonly dataLifecycle: DataLifecycle;
  readonly codexProbe?: CodexInstallationProbe | undefined;
  readonly codexPluginProbe?: CodexPluginProbe | undefined;
  readonly claudeCodeProbe?: ClaudeCodeInstallationProbe | undefined;
  readonly claudeCodeHookProbe?: ClaudeCodeHookProbe | undefined;
  readonly openCodeProbe?: OpenCodeInstallationProbe | undefined;
  readonly openCodePluginProbe?: OpenCodePluginProbe | undefined;
}

/**
 * Constructs first-party Agent adapters. The Core keeps the shared gateway
 * assembly; this owner keeps product-specific probe defaults and extension
 * wiring together without granting either adapter a second domain owner.
 */
export function buildAgentAdapterStack(deps: AgentAdapterStackDeps): {
  readonly codexAdapter: CodexAgentAdapter;
  readonly claudeCodeAdapter: ClaudeCodeAgentAdapter;
  readonly openCodeAdapter: OpenCodeAgentAdapter;
} {
  const limits = {
    inboxMaxPendingEvents: config.inboxMaxPendingEvents.value,
    inboxMaxPendingPayloadBytes: config.inboxMaxPendingPayloadBytes.value,
  };
  const codexAdapter = new CodexAgentAdapter({
    probes: {
      installation: deps.codexProbe ?? (process.platform === 'win32'
        ? new WindowsCodexProbe(config.codexProbeTimeoutMs.value)
        : new PosixCodexProbe(config.codexProbeTimeoutMs.value)),
      plugin: deps.codexPluginProbe ?? new FileCodexPluginProbe(undefined, {
        nodePath: process.execPath,
        bridgeMainPath: defaultCodexBridgeMainPath,
      }),
    },
    userControl: deps.userControl,
    sessions: deps.sessions,
    credentials: deps.credentials,
    bindingCredentialAccount: () =>
      agentBindingCredentialAccount(deps.requestedDataDir, CODEX_AGENT_TYPE),
    observeHistorySession: (observation) => deps.history.codex.observeSession(observation),
    sourceEvidence: deps.sourceEvidence,
    agentRuntime: deps.agentRuntime,
    dataLifecycle: deps.dataLifecycle,
    limits,
    database: deps.database,
  });
  const claudeCodeAdapter = new ClaudeCodeAgentAdapter({
    probes: {
      installation: deps.claudeCodeProbe ?? new NativeClaudeCodeInstallationProbe(
        config.codexProbeTimeoutMs.value,
      ),
      hooks: deps.claudeCodeHookProbe ?? new FileClaudeCodeHookProbe(undefined, {
        nodePath: process.execPath,
        bridgeMainPath: defaultClaudeCodeBridgeMainPath,
      }),
    },
    userControl: deps.userControl,
    sessions: deps.sessions,
    credentials: deps.credentials,
    bindingCredentialAccount: () =>
      agentBindingCredentialAccount(deps.requestedDataDir, CLAUDE_CODE_AGENT_TYPE),
    observeHistorySession: (observation) => deps.history.claudeCode.observeSession(observation),
    sourceEvidence: deps.sourceEvidence,
    agentRuntime: deps.agentRuntime,
    dataLifecycle: deps.dataLifecycle,
    limits,
    database: deps.database,
  });
  const openCodeAdapter = new OpenCodeAgentAdapter({
    probes: {
      installation: deps.openCodeProbe ?? new NativeOpenCodeInstallationProbe(config.codexProbeTimeoutMs.value),
      plugin: deps.openCodePluginProbe ?? new FileOpenCodePluginProbe(undefined, {
        bridgePluginPath: defaultOpenCodeBridgePluginPath,
        installationIdPath: join(defaultOpenCodePluginDir(), '.sapilume-installation-id'),
        installationId: openCodeInstallationIdForDataDir(deps.requestedDataDir),
      }),
    },
    userControl: deps.userControl,
    sessions: deps.sessions,
    credentials: deps.credentials,
    bindingCredentialAccount: () =>
      agentBindingCredentialAccount(deps.requestedDataDir, OPENCODE_AGENT_TYPE),
    observeHistorySession: (observation) => deps.history.openCode.observeSession(observation),
    sourceEvidence: deps.sourceEvidence,
    agentRuntime: deps.agentRuntime,
    dataLifecycle: deps.dataLifecycle,
    limits,
    database: deps.database,
  });
  return { codexAdapter, claudeCodeAdapter, openCodeAdapter };
}
