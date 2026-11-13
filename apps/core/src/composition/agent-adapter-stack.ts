import { homedir } from 'node:os';
import { WorkBuddyAgentAdapter } from '../adapters/workbuddy/workbuddy-agent-adapter.js';
import { FileWorkBuddyHookProbe } from '../adapters/workbuddy/workbuddy-hook-probe.js';
import { NativeWorkBuddyInstallationProbe } from '../adapters/workbuddy/workbuddy-probe.js';
import type { WorkBuddyProbes } from '../adapters/workbuddy/workbuddy-observation.js';
import { WORKBUDDY_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { defaultWorkBuddyBridgeMainPath } from './paths.js';
import { join } from 'node:path';
import { defaultClinePluginDir } from '@sapilume/agent-connector-bridge/cline-profile-paths';
import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import { installationAgentBindingCredentialAccountV2 } from '@sapilume/contracts/credential-account';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { ClaudeCodeAgentAdapter } from '../adapters/claude-code/claude-code-agent-adapter.js';
import { FileClaudeCodeHookProbe } from '../adapters/claude-code/claude-code-hook-probe.js';
import type { ClaudeCodeHookProbe, ClaudeCodeInstallationProbe } from '../adapters/claude-code/claude-code-observation.js';
import { ClaudeCodeInstallationProbe as NativeClaudeCodeInstallationProbe } from '../adapters/claude-code/platform/claude-code-probe.js';
import { ClineAgentAdapter } from '../adapters/cline/cline-agent-adapter.js';
import type { ClineInstallationProbe, ClinePluginProbe } from '../adapters/cline/cline-observation.js';
import { FileClinePluginProbe } from '../adapters/cline/cline-plugin-probe.js';
import { ClineInstallationProbe as NativeClineInstallationProbe } from '../adapters/cline/platform/cline-probe.js';
import { CodexAgentAdapter } from '../adapters/codex/codex-agent-adapter.js';
import type { CodexInstallationProbe, CodexPluginProbe } from '../adapters/codex/codex-observation.js';
import { createCodexPlatformPolicy } from '../adapters/codex/codex-platform-policy.js';
import { FileCodexPluginProbe } from '../adapters/codex/codex-plugin-probe.js';
import { HermesAgentAdapter } from '../adapters/hermes/hermes-agent-adapter.js';
import type { HermesInstallationProbe, HermesPluginProbe } from '../adapters/hermes/hermes-observation.js';
import { defaultHermesPluginDir } from '../adapters/hermes/hermes-paths.js';
import { FileHermesPluginProbe } from '../adapters/hermes/hermes-plugin-probe.js';
import { HermesInstallationProbe as NativeHermesInstallationProbe } from '../adapters/hermes/platform/hermes-probe.js';
import { OpenClawAgentAdapter } from '../adapters/openclaw/openclaw-agent-adapter.js';
import type { OpenClawInstallationProbe, OpenClawPluginProbe } from '../adapters/openclaw/openclaw-observation.js';
import { defaultOpenClawPluginRoot } from '../adapters/openclaw/openclaw-paths.js';
import { createOpenClawPlatformComposition } from '../adapters/openclaw/openclaw-platform-composition.js';
import { OpenCodeAgentAdapter } from '../adapters/opencode/opencode-agent-adapter.js';
import type { OpenCodeInstallationProbe, OpenCodePluginProbe } from '../adapters/opencode/opencode-observation.js';
import { defaultOpenCodePluginDir } from '../adapters/opencode/opencode-paths.js';
import { FileOpenCodePluginProbe } from '../adapters/opencode/opencode-plugin-probe.js';
import { OpenCodeInstallationProbe as NativeOpenCodeInstallationProbe } from '../adapters/opencode/platform/opencode-probe.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { config } from '../config.js';
import type { InMemoryAgentSessionStore } from '../gateway/local-agent-gateway/agent-session-store.js';
import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import {
  CLAUDE_CODE_AGENT_TYPE,
  CLINE_AGENT_TYPE,
  CODEX_AGENT_TYPE,
  HERMES_AGENT_TYPE,
  OPENCLAW_AGENT_TYPE,
  OPENCODE_AGENT_TYPE,
} from '../modules/user-control/agent-catalog.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { type InstallLayout, managedAgentPaths } from './install-layout.js';
import {
  codexPluginTemplatesDir,
  defaultClaudeCodeBridgeMainPath,
  defaultClineBridgePluginPath,
  defaultCodexBridgeMainPath,
  defaultHermesBridgeMainPath,
  defaultOpenClawBridgePluginPath,
  defaultOpenCodeBridgePluginPath,
} from './paths.js';
import type { ConversationHistoryStack } from './source-conversation-history-stack.js';

export interface AgentAdapterStackDeps {
  readonly nativeCapabilities: import('../application/native-capability-commands.js').NativeCapabilityCommands;
  readonly managedInstallLayout?: InstallLayout | undefined;
  readonly database: SqliteDatabase;
  readonly requestedDataDir: string;
  readonly installationId: string;
  readonly credentials: SecureCredentialStore;
  readonly userControl: UserControl;
  readonly sessions: InMemoryAgentSessionStore;
  readonly history: ConversationHistoryStack;
  readonly sourceEvidence: SourceEvidence;
  readonly agentRuntime: AgentRuntime;
  readonly dataLifecycle: DataLifecycle;
  readonly workBuddyProbe?: WorkBuddyProbes['installation'] | undefined;
  readonly workBuddyHookProbe?: WorkBuddyProbes['hooks'] | undefined;
  readonly workBuddyProfileRoot?: string | undefined;
  readonly codexProbe?: CodexInstallationProbe | undefined;
  readonly codexPluginProbe?: CodexPluginProbe | undefined;
  readonly claudeCodeProbe?: ClaudeCodeInstallationProbe | undefined;
  readonly claudeCodeHookProbe?: ClaudeCodeHookProbe | undefined;
  readonly openCodeProbe?: OpenCodeInstallationProbe | undefined;
  readonly openCodePluginProbe?: OpenCodePluginProbe | undefined;
  readonly hermesProbe?: HermesInstallationProbe | undefined;
  readonly hermesPluginProbe?: HermesPluginProbe | undefined;
  readonly clineProbe?: ClineInstallationProbe | undefined;
  readonly clinePluginProbe?: ClinePluginProbe | undefined;
  readonly openClawProbe?: OpenClawInstallationProbe | undefined;
  readonly openClawPluginProbe?: OpenClawPluginProbe | undefined;
}

/**
 * Constructs first-party Agent adapters. The Core keeps the shared gateway
 * assembly; this owner keeps product-specific probe defaults and extension
 * wiring together without granting either adapter a second domain owner.
 */
export function buildAgentAdapterStack(deps: AgentAdapterStackDeps): {
  readonly workBuddyAdapter: WorkBuddyAgentAdapter;
  readonly codexAdapter: CodexAgentAdapter;
  readonly claudeCodeAdapter: ClaudeCodeAgentAdapter;
  readonly openCodeAdapter: OpenCodeAgentAdapter;
  readonly hermesAdapter: HermesAgentAdapter;
  readonly clineAdapter: ClineAgentAdapter;
  readonly openClawAdapter: OpenClawAgentAdapter;
} {
  const limits = {
    inboxMaxPendingEvents: config.inboxMaxPendingEvents.value,
    inboxMaxPendingPayloadBytes: config.inboxMaxPendingPayloadBytes.value,
  };
  const codexPlatformPolicy = createCodexPlatformPolicy();
  const layout = deps.managedInstallLayout;
  const managed = layout === undefined ? undefined : managedAgentPaths(layout);
  const workBuddyProfile = deps.workBuddyProfileRoot ?? process.env['WORKBUDDY_CONFIG_DIR'] ?? join(layout?.homeDir ?? homedir(), '.workbuddy');
  const workBuddyAdapter = new WorkBuddyAgentAdapter({
    profileRoot: workBuddyProfile,
    probes: {
      installation: deps.workBuddyProbe ?? new NativeWorkBuddyInstallationProbe(workBuddyProfile),
      hooks:
        deps.workBuddyHookProbe ??
        new FileWorkBuddyHookProbe({
          profileRoot: workBuddyProfile,
          nodePath: managed?.nodePath ?? process.execPath,
          bridgeMainPath: managed?.assets['workbuddy-connector/main.js'] ?? defaultWorkBuddyBridgeMainPath,
          dataDir: managed?.dataDir ?? deps.requestedDataDir,
        }),
    },
    userControl: deps.userControl,
    sessions: deps.sessions,
    credentials: deps.credentials,
    bindingCredentialAccount: () => installationAgentBindingCredentialAccountV2(deps.installationId, WORKBUDDY_AGENT_TYPE),
    observeHistorySession: (observation) => deps.history.workBuddy.observeSession(observation),
    sourceEvidence: deps.sourceEvidence,
    agentRuntime: deps.agentRuntime,
    dataLifecycle: deps.dataLifecycle,
    limits,
    database: deps.database,
  });
  const codexAdapter = new CodexAgentAdapter({
    probes: {
      installation: deps.codexProbe ?? codexPlatformPolicy.createInstallationProbe(config.codexProbeTimeoutMs.value),
      plugin:
        deps.codexPluginProbe ??
        new FileCodexPluginProbe(
          layout?.codexHome,
          {
            nodePath: managed?.nodePath ?? process.execPath,
            bridgeMainPath: managed?.assets['codex-connector/main.js'] ?? defaultCodexBridgeMainPath,
            templatesDir: managed?.assets['codex-marketplace'] ?? layout?.templatesDir ?? codexPluginTemplatesDir,
          },
          codexPlatformPolicy,
        ),
    },
    nativeCapabilities: deps.nativeCapabilities,
    userControl: deps.userControl,
    sessions: deps.sessions,
    credentials: deps.credentials,
    bindingCredentialAccount: () => installationAgentBindingCredentialAccountV2(deps.installationId, CODEX_AGENT_TYPE),
    observeHistorySession: (observation) => deps.history.codex.observeSession(observation),
    sourceEvidence: deps.sourceEvidence,
    agentRuntime: deps.agentRuntime,
    dataLifecycle: deps.dataLifecycle,
    limits,
    database: deps.database,
  });
  const claudeCodeAdapter = new ClaudeCodeAgentAdapter({
    probes: {
      installation: deps.claudeCodeProbe ?? new NativeClaudeCodeInstallationProbe(config.codexProbeTimeoutMs.value),
      hooks:
        deps.claudeCodeHookProbe ??
        new FileClaudeCodeHookProbe(layout?.claudeCodeHome, {
          nodePath: managed?.nodePath ?? process.execPath,
          bridgeMainPath: managed?.assets['claude-code-connector/main.js'] ?? defaultClaudeCodeBridgeMainPath,
        }),
    },
    userControl: deps.userControl,
    sessions: deps.sessions,
    credentials: deps.credentials,
    bindingCredentialAccount: () => installationAgentBindingCredentialAccountV2(deps.installationId, CLAUDE_CODE_AGENT_TYPE),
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
      plugin:
        deps.openCodePluginProbe ??
        new FileOpenCodePluginProbe(managed?.openCodePluginDir, {
          bridgePluginPath: managed?.assets['opencode-connector/plugin.js'] ?? defaultOpenCodeBridgePluginPath,
          dataDir: managed?.dataDir ?? deps.requestedDataDir,
          installationIdPath: managed?.openCodeInstallationIdPath ?? join(defaultOpenCodePluginDir(), '.sapilume-installation-id'),
          installationId: deps.installationId,
        }),
    },
    userControl: deps.userControl,
    sessions: deps.sessions,
    credentials: deps.credentials,
    bindingCredentialAccount: () => installationAgentBindingCredentialAccountV2(deps.installationId, OPENCODE_AGENT_TYPE),
    observeHistorySession: (observation) => deps.history.openCode.observeSession(observation),
    sourceEvidence: deps.sourceEvidence,
    agentRuntime: deps.agentRuntime,
    dataLifecycle: deps.dataLifecycle,
    limits,
    database: deps.database,
  });
  const hermesPluginDir = managed?.hermesPluginDir ?? defaultHermesPluginDir();
  const hermesAdapter = new HermesAgentAdapter({
    probes: {
      installation: deps.hermesProbe ?? new NativeHermesInstallationProbe(config.codexProbeTimeoutMs.value),
      plugin:
        deps.hermesPluginProbe ??
        new FileHermesPluginProbe(
          hermesPluginDir,
          {
            nodePath: managed?.nodePath ?? process.execPath,
            bridgeMainPath: managed?.assets['hermes-connector/main.js'] ?? defaultHermesBridgeMainPath,
            dataDir: managed?.dataDir ?? deps.requestedDataDir,
            installationIdPath: managed?.hermesInstallationIdPath ?? join(hermesPluginDir, HERMES_INSTALLATION_ID_FILENAME),
            installationId: deps.installationId,
          },
          { hermesHome: layout?.hermesHome },
        ),
    },
    userControl: deps.userControl,
    sessions: deps.sessions,
    credentials: deps.credentials,
    bindingCredentialAccount: () => installationAgentBindingCredentialAccountV2(deps.installationId, HERMES_AGENT_TYPE),
    observeHistorySession: (observation) => deps.history.hermes.observeSession(observation),
    sourceEvidence: deps.sourceEvidence,
    agentRuntime: deps.agentRuntime,
    dataLifecycle: deps.dataLifecycle,
    limits,
    database: deps.database,
  });
  const clinePluginDir = managed?.clinePluginDir ?? defaultClinePluginDir();
  const clineAdapter = new ClineAgentAdapter({
    probes: {
      installation: deps.clineProbe ?? new NativeClineInstallationProbe(config.codexProbeTimeoutMs.value),
      plugin:
        deps.clinePluginProbe ??
        new FileClinePluginProbe(clinePluginDir, {
          bridgePluginPath: managed?.assets['cline-connector/plugin.js'] ?? defaultClineBridgePluginPath,
          dataDir: managed?.dataDir ?? deps.requestedDataDir,
          installationIdPath: managed?.clineInstallationIdPath ?? join(clinePluginDir, CLINE_INSTALLATION_ID_FILENAME),
          installationId: deps.installationId,
        }),
    },
    userControl: deps.userControl,
    sessions: deps.sessions,
    credentials: deps.credentials,
    bindingCredentialAccount: () => installationAgentBindingCredentialAccountV2(deps.installationId, CLINE_AGENT_TYPE),
    observeHistorySession: (observation) => deps.history.cline.observeSession(observation),
    sourceEvidence: deps.sourceEvidence,
    agentRuntime: deps.agentRuntime,
    dataLifecycle: deps.dataLifecycle,
    limits,
    database: deps.database,
  });
  const openClawPluginRoot = managed?.openClawPluginRoot ?? defaultOpenClawPluginRoot(deps.requestedDataDir);
  const openClawPlatform = createOpenClawPlatformComposition({
    timeoutMs: config.codexProbeTimeoutMs.value,
    dataDir: managed?.dataDir ?? deps.requestedDataDir,
    pluginRoot: openClawPluginRoot,
    bridgePluginPath: managed?.assets['openclaw-connector/plugin.js'] ?? defaultOpenClawBridgePluginPath,
    ...(layout === undefined
      ? {}
      : { environment: { ...process.env, OPENCLAW_STATE_DIR: layout.openClawStateDir, OPENCLAW_CONFIG_PATH: layout.openClawConfigPath } }),
    installationId: deps.installationId,
  });
  const openClawAdapter = new OpenClawAgentAdapter({
    probes: {
      installation: deps.openClawProbe ?? openClawPlatform.probes.installation,
      plugin: deps.openClawPluginProbe ?? openClawPlatform.probes.plugin,
    },
    requireSupportedVersionForDefaultPreference: openClawPlatform.requireSupportedVersionForDefaultPreference,
    userControl: deps.userControl,
    sessions: deps.sessions,
    credentials: deps.credentials,
    bindingCredentialAccount: () => installationAgentBindingCredentialAccountV2(deps.installationId, OPENCLAW_AGENT_TYPE),
    observeHistorySession: (observation) => deps.history.openClaw.observeSession(observation),
    sourceEvidence: deps.sourceEvidence,
    agentRuntime: deps.agentRuntime,
    dataLifecycle: deps.dataLifecycle,
    limits,
    database: deps.database,
  });
  return { workBuddyAdapter, codexAdapter, claudeCodeAdapter, openCodeAdapter, hermesAdapter, clineAdapter, openClawAdapter };
}
