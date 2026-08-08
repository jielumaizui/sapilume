import type {
  AgentConnectionReasonCode,
  AgentConnectionState,
  AgentObservedState,
} from '@sapilume/contracts/connector-contract';
import type { AgentSessionRecord } from '../../adapters/sqlite/agent-session-repository.js';
import type {
  ConnectorInboxClaim,
  ConnectorInboxRecord,
} from '../../adapters/sqlite/connector-inbox-repository.js';
import type { LocalAgentBinding } from '../../modules/user-control/user-control-contract.js';
import type { SupportedAgentDescriptor } from './catalog.js';

/**
 * Per-surface probe facts for one supported agent. `version: null` with
 * `error: null` means "not found"; an error means the surface probe itself
 * failed, so failures on one surface never discard facts from another. All
 * OS mechanics (PATH, application bundles, extension directories) stay
 * behind the probe port.
 */
export interface CodexSurfaceProbe {
  readonly version: string | null;
  readonly error: string | null;
}

export interface CodexProbeResult {
  readonly cli: CodexSurfaceProbe;
  readonly desktop: CodexSurfaceProbe;
  readonly ideExtensionDetected: boolean;
  /** A missing extension directory is normal absence; unreadable metadata is a probe failure. */
  readonly ideExtensionError: string | null;
  /** Codex's own installation identity ($CODEX_HOME/installation_id). */
  readonly codexInstallationId: string | null;
  /** Distinguishes normal absence from an unreadable/damaged identity path. */
  readonly codexInstallationIdError: string | null;
}

export interface CodexInstallationProbe {
  probeCodex(): Promise<CodexProbeResult>;
}

/** Read-only Sapilume plugin state inside a Codex home. */
export interface CodexPluginStatus {
  readonly marketplaceRegistered: boolean;
  /** Exact local source recorded by Codex for the Sapilume marketplace. */
  readonly marketplaceSource: string | null;
  readonly pluginRegistered: boolean;
  readonly cachePresent: boolean;
  readonly pluginInstalled: boolean;
  readonly pluginEnabled: boolean;
  readonly installedVersion: string | null;
  readonly mcpServerConfigured: boolean;
  /** Canonical digest of the validated manifest, Hook and MCP definitions. */
  readonly definitionDigest: string | null;
  readonly error: string | null;
}

export interface CodexPluginProbe {
  probeCodexPlugin(): Promise<CodexPluginStatus>;
}

export interface CodexProbes {
  readonly installation: CodexInstallationProbe;
  readonly plugin: CodexPluginProbe;
}

/** Narrow store port for the ConnectorInbox (lag_*). */
export interface ConnectorInboxStore {
  insertAccepted(input: {
    identityKey: string;
    turnId: string;
    agentRegistrationId: string;
    connectorInstallationId: string;
    agentSessionGeneration: number;
    projectId: string;
    projectResolution: 'EXACT' | 'AUTHORIZED_DEFAULT';
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    nativeSessionId: string;
    nativeTurnId: string;
    stopCycle: number | null;
    stopHookActive: boolean | null;
    bridgeRequestId: string;
    payloadSha256: string;
    payload: string;
    permissionGeneration: number;
    deletionGenerationObserved: number;
    occurredAtMs: number | null;
    capturedAtMs: number;
  }): ConnectorInboxRecord;
  get(inboxId: string): ConnectorInboxRecord | null;
  findByIdentityKey(identityKey: string): ConnectorInboxRecord | null;
  findStopByBridgeRequest(
    agentRegistrationId: string,
    connectorInstallationId: string,
    nativeSessionId: string,
    nativeTurnId: string,
    bridgeRequestId: string,
  ): ConnectorInboxRecord | null;
  pendingVolume(): { rows: number; payloadBytes: number };
  hasEarlierPending(turnId: string, acceptanceSeq: number): boolean;
  claimSpecific(inboxId: string, leaseMs: number): ConnectorInboxClaim | null;
  releaseClaim(inboxId: string, claimToken: string, restoreStatus: 'accepted' | 'retry_wait'): void;
  completeClaimCommitted(
    inboxId: string,
    claimToken: string,
    sourceRevisionId: string | null,
    sourceGeneration: number | null,
  ): void;
  completeClaimDiscarded(inboxId: string, claimToken: string, errorCode: string): void;
  failClaimTerminal(inboxId: string, claimToken: string, errorCode: string): void;
}

export class LocalAgentGatewayNotSynced extends Error {
  readonly code = 'LOCAL_AGENT_GATEWAY_NOT_SYNCED';

  constructor() {
    super('LocalAgentGateway has not completed a catalog sync yet');
    this.name = 'LocalAgentGatewayNotSynced';
  }
}

export class AgentBindingInvalid extends Error {
  readonly code = 'AGENT_BINDING_INVALID';

  constructor() {
    super('The presented LocalAgentBinding credential is missing or invalid');
    this.name = 'AgentBindingInvalid';
  }
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/** Numeric semver compare; returns a negative, zero or positive number. */
export function compareVersions(left: string, right: string): number {
  const leftParts = left.split('.').map(Number);
  const rightParts = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

type SurfaceStatus =
  | { readonly kind: 'usable'; readonly version: string }
  | { readonly kind: 'outdated'; readonly version: string }
  | { readonly kind: 'probe-error' }
  | { readonly kind: 'absent' };

function classifySurface(
  surface: CodexSurfaceProbe,
  descriptor: SupportedAgentDescriptor,
): SurfaceStatus {
  if (surface.error !== null) {
    return { kind: 'probe-error' };
  }
  if (surface.version === null) {
    return { kind: 'absent' };
  }
  if (!VERSION_PATTERN.test(surface.version)) {
    return { kind: 'probe-error' };
  }
  return compareVersions(surface.version, descriptor.minSupportedVersion) >= 0
    ? { kind: 'usable', version: surface.version }
    : { kind: 'outdated', version: surface.version };
}

export function classifyDetection(
  detection: CodexProbeResult,
  descriptor: SupportedAgentDescriptor,
): { cli: SurfaceStatus; desktop: SurfaceStatus; usable: boolean } {
  const cli = classifySurface(detection.cli, descriptor);
  const desktop = classifySurface(detection.desktop, descriptor);
  return {
    cli,
    desktop,
    usable: cli.kind === 'usable' || desktop.kind === 'usable',
  };
}

/** Bilingual user actions for preflight outcomes that need one. */
export const PREFLIGHT_USER_ACTIONS = {
  PROJECT_AMBIGUOUS: {
    zh: 'Sapilume 无法确定当前对话属于哪个项目：请在 Agents 页调整目录/会话映射或默认项目。',
    en: 'Sapilume cannot tell which project this conversation belongs to: adjust the directory/session mapping or default project on the Agents page.',
  },
  PROJECT_UNBOUND: {
    zh: '当前对话未绑定项目：请在 Agents 页为 Codex 选择默认项目或添加目录映射。',
    en: 'This conversation is not bound to a project: set a default project for Codex or add a directory mapping on the Agents page.',
  },
} as const;

export const PLUGIN_NOT_PROBED: CodexPluginStatus = {
  marketplaceRegistered: false,
  marketplaceSource: null,
  pluginRegistered: false,
  cachePresent: false,
  pluginInstalled: false,
  pluginEnabled: false,
  installedVersion: null,
  mcpServerConfigured: false,
  definitionDigest: null,
  error: 'plugin probe has not run',
};

/**
 * Maps normalized detection, plugin, binding and session facts to the
 * observed connection state using best-surface arbitration. The mapping is
 * deliberately preference-independent: AgentConnectionPreference is the
 * user's expectation and is displayed separately.
 */
export function observedStateOf(
  detection: CodexProbeResult,
  plugin: CodexPluginStatus,
  descriptor: SupportedAgentDescriptor,
  link: { binding: LocalAgentBinding | null; session: AgentSessionRecord | null },
): AgentObservedState {
  const base = {
    cliVersion: detection.cli.version,
    desktopVersion: detection.desktop.version,
    ideExtensionDetected: detection.ideExtensionDetected,
    pluginInstalled: plugin.pluginInstalled,
    pluginVersion: plugin.installedVersion,
    mcpServerConfigured: plugin.mcpServerConfigured,
  };
  const withReason = (
    state: AgentConnectionState,
    reasonCode: AgentConnectionReasonCode | null,
  ): AgentObservedState => ({ ...base, state, reasonCode });

  const { cli, desktop, usable } = classifyDetection(detection, descriptor);
  if (detection.codexInstallationIdError !== null) {
    return withReason('ERROR', 'CODEX_PROBE_FAILED');
  }
  if (usable) {
    if (plugin.error !== null) {
      return withReason('ERROR', 'CODEX_PROBE_FAILED');
    }
    if (!plugin.marketplaceRegistered || plugin.installedVersion === null) {
      return withReason('CONNECTING', 'CODEX_PLUGIN_NOT_INSTALLED');
    }
    if (!plugin.pluginEnabled) {
      return withReason('CONNECTING', 'CODEX_PLUGIN_DISABLED');
    }
    if (plugin.installedVersion !== descriptor.expectedPluginVersion) {
      return withReason('INCOMPATIBLE', 'CODEX_PLUGIN_VERSION_MISMATCH');
    }
    if (!plugin.pluginInstalled || plugin.definitionDigest === null) {
      return withReason('ERROR', 'CODEX_PLUGIN_DAMAGED');
    }
    if (link.binding === null) {
      // No successful handshake yet: Hook trust has not been confirmed.
      return withReason('CONNECTING', 'CODEX_HOOK_TRUST_REQUIRED');
    }
    if (
      detection.codexInstallationId !== null &&
      link.binding.agentInstallationId !== detection.codexInstallationId
    ) {
      return withReason('REBIND_REQUIRED', 'BINDING_CONFLICT');
    }
    if (link.binding.observedPluginDefinitionDigest !== plugin.definitionDigest) {
      return withReason('CONNECTING', 'CODEX_HOOK_TRUST_REQUIRED');
    }
    // CONNECTED is now produced only by at least one authenticated native
    // lifecycle observed in this core epoch. SessionEnd removes that exact
    // native session; no binding/open-row surrogate can manufacture green.
    return (link.session?.activeNativeSessionIds.length ?? 0) > 0
      ? withReason('CONNECTED', null)
      : withReason('DETACHED', null);
  }
  // A known-outdated installation outranks errors on the other surface.
  if (cli.kind === 'outdated' || desktop.kind === 'outdated') {
    return withReason('INCOMPATIBLE', 'CODEX_VERSION_UNSUPPORTED');
  }
  if (cli.kind === 'probe-error' || desktop.kind === 'probe-error') {
    return withReason('ERROR', 'CODEX_PROBE_FAILED');
  }
  if (detection.ideExtensionError !== null) {
    return withReason('ERROR', 'CODEX_PROBE_FAILED');
  }
  if (detection.ideExtensionDetected) {
    return withReason('INCOMPATIBLE', 'CODEX_SURFACE_UNSUPPORTED');
  }
  return withReason('WAITING_FOR_AGENT', 'CODEX_NOT_FOUND');
}
