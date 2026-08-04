import {
  CONNECTOR_CONTRACT_VERSION,
  type AgentConnectionReasonCode,
  type AgentConnectionState,
  type AgentObservedState,
  type ConnectorStatusResponse,
} from '@sapilume/contracts/connector-contract';
import type { SupportedAgentType } from '../../modules/user-control/user-control-contract.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentListEntry } from './agent-connection-contract.js';
import {
  SUPPORTED_AGENT_CATALOG,
  type SupportedAgentDescriptor,
} from './catalog.js';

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
}

export interface CodexInstallationProbe {
  probeCodex(): Promise<CodexProbeResult>;
}

/** Read-only Sapilume plugin state inside a Codex home. */
export interface CodexPluginStatus {
  readonly marketplaceRegistered: boolean;
  readonly pluginInstalled: boolean;
  readonly pluginEnabled: boolean;
  readonly installedVersion: string | null;
  readonly mcpServerConfigured: boolean;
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

function classifyDetection(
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

const PLUGIN_NOT_PROBED: CodexPluginStatus = {
  marketplaceRegistered: false,
  pluginInstalled: false,
  pluginEnabled: false,
  installedVersion: null,
  mcpServerConfigured: false,
  error: 'plugin probe has not run',
};

/**
 * Maps normalized detection and plugin facts to the observed connection
 * state using best-surface arbitration: any usable surface makes the agent
 * connectable; a present-but-outdated surface outranks probe errors; an IDE
 * extension alone is never reported as supported. The mapping is deliberately
 * preference-independent: AgentConnectionPreference is the user's expectation
 * and is displayed separately.
 */
export function observedStateOf(
  detection: CodexProbeResult,
  plugin: CodexPluginStatus,
  descriptor: SupportedAgentDescriptor,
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
    reasonCode: AgentConnectionReasonCode,
  ): AgentObservedState => ({ ...base, state, reasonCode });

  const { cli, desktop, usable } = classifyDetection(detection, descriptor);
  if (usable) {
    if (plugin.error !== null) {
      return withReason('ERROR', 'CODEX_PROBE_FAILED');
    }
    if (!plugin.marketplaceRegistered || !plugin.pluginInstalled) {
      return withReason('CONNECTING', 'CODEX_PLUGIN_NOT_INSTALLED');
    }
    if (!plugin.pluginEnabled) {
      return withReason('CONNECTING', 'CODEX_PLUGIN_DISABLED');
    }
    if (plugin.installedVersion !== descriptor.expectedPluginVersion) {
      return withReason('INCOMPATIBLE', 'CODEX_PLUGIN_VERSION_MISMATCH');
    }
    // The plugin is in place; Hook trust is confirmed by the user in Codex
    // and becomes visible to Sapilume through the first SessionStart
    // handshake (F0-05).
    return withReason('CONNECTING', 'CODEX_HOOK_TRUST_REQUIRED');
  }
  // A known-outdated installation outranks errors on the other surface.
  if (cli.kind === 'outdated' || desktop.kind === 'outdated') {
    return withReason('INCOMPATIBLE', 'CODEX_VERSION_UNSUPPORTED');
  }
  if (cli.kind === 'probe-error' || desktop.kind === 'probe-error') {
    return withReason('ERROR', 'CODEX_PROBE_FAILED');
  }
  if (detection.ideExtensionDetected) {
    return withReason('INCOMPATIBLE', 'CODEX_SURFACE_UNSUPPORTED');
  }
  return withReason('WAITING_FOR_AGENT', 'CODEX_NOT_FOUND');
}

/**
 * LocalAgentGateway (F0-03/F0-04): runs the SupportedAgentCatalog sync, owns
 * the transient observed state (installation + plugin facts), and assembles
 * the desired/observed read model. It is an application gateway, not a
 * domain module: registrations and preferences stay with UserControl.
 */
export class LocalAgentGateway {
  private readonly detections = new Map<SupportedAgentType, CodexProbeResult>();
  private readonly pluginStatuses = new Map<SupportedAgentType, CodexPluginStatus>();

  constructor(
    private readonly dependencies: {
      userControl: UserControl;
      probes: Partial<Record<SupportedAgentType, CodexProbes>>;
    },
  ) {}

  /**
   * Probes every catalog entry and registers newcomers. The default
   * preference is computed only at registration creation: enabled solely when
   * the initial deployment sync finds a detected, compatible installation.
   * Later syncs never touch the stored preference.
   */
  async syncCatalog(options: { initialDeploymentSync: boolean }): Promise<void> {
    for (const descriptor of SUPPORTED_AGENT_CATALOG) {
      const probes = this.dependencies.probes[descriptor.agentType];
      const [detection, pluginStatus] = await Promise.all([
        this.safeProbeInstallation(descriptor, probes?.installation),
        this.safeProbePlugin(descriptor, probes?.plugin),
      ]);
      this.detections.set(descriptor.agentType, detection);
      this.pluginStatuses.set(descriptor.agentType, pluginStatus);
      const usable = classifyDetection(detection, descriptor).usable;
      const defaultPreference =
        options.initialDeploymentSync && usable ? 'enabled' : 'disabled';
      this.dependencies.userControl.registerAgent(descriptor.agentType, defaultPreference);
    }
  }

  listAgents(): AgentListEntry[] {
    const connections = this.dependencies.userControl.listAgentConnections();
    return SUPPORTED_AGENT_CATALOG.map((descriptor) => {
      const detection = this.detections.get(descriptor.agentType);
      const pluginStatus = this.pluginStatuses.get(descriptor.agentType);
      const connection = connections.find((entry) => entry.agentType === descriptor.agentType);
      if (detection === undefined || pluginStatus === undefined || connection === undefined) {
        throw new LocalAgentGatewayNotSynced();
      }
      return {
        agentRegistrationId: connection.agentRegistrationId,
        agentType: descriptor.agentType,
        displayName: descriptor.displayName,
        preference: connection.preference,
        observed: observedStateOf(detection, pluginStatus, descriptor),
      };
    });
  }

  /** Non-sensitive connector status for the MCP `connector_status` tool. */
  connectorStatus(agentType: SupportedAgentType): ConnectorStatusResponse {
    const descriptor = SUPPORTED_AGENT_CATALOG.find((entry) => entry.agentType === agentType);
    const detection = this.detections.get(agentType);
    const pluginStatus = this.pluginStatuses.get(agentType);
    if (descriptor === undefined || detection === undefined || pluginStatus === undefined) {
      throw new LocalAgentGatewayNotSynced();
    }
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentType === agentType);
    return {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      agentType,
      registration:
        connection === undefined
          ? null
          : {
              agentRegistrationId: connection.agentRegistrationId,
              preference: connection.preference,
            },
      observed: observedStateOf(detection, pluginStatus, descriptor),
      plugin:
        pluginStatus.error === null
          ? {
              marketplaceRegistered: pluginStatus.marketplaceRegistered,
              installed: pluginStatus.pluginInstalled,
              enabled: pluginStatus.pluginEnabled,
              installedVersion: pluginStatus.installedVersion,
              mcpServerConfigured: pluginStatus.mcpServerConfigured,
            }
          : null,
    };
  }

  private async safeProbeInstallation(
    descriptor: SupportedAgentDescriptor,
    probe: CodexInstallationProbe | undefined,
  ): Promise<CodexProbeResult> {
    const absent: CodexSurfaceProbe = { version: null, error: null };
    if (probe === undefined) {
      const error = `no installation probe registered for ${descriptor.agentType}`;
      return {
        cli: { ...absent, error },
        desktop: { ...absent, error },
        ideExtensionDetected: false,
      };
    }
    try {
      return await probe.probeCodex();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        cli: { ...absent, error: message },
        desktop: { ...absent, error: message },
        ideExtensionDetected: false,
      };
    }
  }

  private async safeProbePlugin(
    descriptor: SupportedAgentDescriptor,
    probe: CodexPluginProbe | undefined,
  ): Promise<CodexPluginStatus> {
    if (probe === undefined) {
      return { ...PLUGIN_NOT_PROBED, error: `no plugin probe registered for ${descriptor.agentType}` };
    }
    try {
      return await probe.probeCodexPlugin();
    } catch (error) {
      return {
        ...PLUGIN_NOT_PROBED,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
