import type {
  AgentConnectionReasonCode,
  AgentConnectionState,
  AgentObservedState,
} from '@sapilume/contracts/connector-contract';
import type { AgentSessionRecord } from './agent-session-store.js';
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
