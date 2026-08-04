import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  CONNECTOR_CONTRACT_VERSION,
  type AgentConnectionReasonCode,
  type AgentConnectionState,
  type AgentObservedState,
  type BootstrapHandshakeRequest,
  type BootstrapHandshakeResponse,
  type ConnectorStatusResponse,
  type ExchangeHandshakeRequest,
  type ExchangeHandshakeResponse,
  type ExchangePreflightRequest,
  type ExchangePreflightResponse,
} from '@sapilume/contracts/connector-contract';
import type { DataUsePermissionView } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type {
  LocalAgentBinding,
  SupportedAgentType,
} from '../../modules/user-control/user-control-contract.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import type { AgentSessionRecord } from '../../adapters/sqlite/agent-session-repository.js';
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
  /** Codex's own installation identity ($CODEX_HOME/installation_id). */
  readonly codexInstallationId: string | null;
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

/** Narrow store port for AgentSession generations (lag_*). */
export interface AgentSessionStore {
  closeAllOpen(): void;
  closeOpen(agentRegistrationId: string): void;
  findOpen(agentRegistrationId: string): AgentSessionRecord | null;
  openNext(agentRegistrationId: string, agentSessionId: string): AgentSessionRecord;
  recordNativeSession(agentSessionId: string, nativeSessionId: string): void;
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

/** Bilingual user actions for preflight outcomes that need one. */
const PREFLIGHT_USER_ACTIONS = {
  PROJECT_AMBIGUOUS: {
    zh: 'Sapilume 无法确定当前对话属于哪个项目：请在 Agents 页调整目录/会话映射或默认项目。',
    en: 'Sapilume cannot tell which project this conversation belongs to: adjust the directory/session mapping or default project on the Agents page.',
  },
  PROJECT_UNBOUND: {
    zh: '当前对话未绑定项目：请在 Agents 页为 Codex 选择默认项目或添加目录映射。',
    en: 'This conversation is not bound to a project: set a default project for Codex or add a directory mapping on the Agents page.',
  },
} as const;

const PLUGIN_NOT_PROBED: CodexPluginStatus = {
  marketplaceRegistered: false,
  pluginInstalled: false,
  pluginEnabled: false,
  installedVersion: null,
  mcpServerConfigured: false,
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
  link: { binding: LocalAgentBinding | null; hasOpenSession: boolean },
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
    // A binding exists, so Hook trust was proven by a real handshake. An open
    // generation means the agent is currently connected; otherwise the next
    // lifecycle event will reopen one.
    return link.hasOpenSession ? withReason('CONNECTED', null) : withReason('CONNECTING', null);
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

function sha256Hex(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/**
 * LocalAgentGateway: catalog sync, Binding handshake/repair/rebind and
 * AgentSession generations. It is an application gateway, not a domain
 * module: registrations, preferences and binding metadata stay with
 * UserControl; secrets stay in the SecureCredentialStore; the database only
 * stores the secret's SHA-256 fingerprint.
 */
export class LocalAgentGateway {
  private readonly detections = new Map<SupportedAgentType, CodexProbeResult>();
  private readonly pluginStatuses = new Map<SupportedAgentType, CodexPluginStatus>();
  /**
   * Binding establishment touches the Keychain asynchronously; this per-
   * registration chain serializes it inside the single core process so two
   * simultaneous first handshakes can never split the Keychain secret from
   * the database fingerprint.
   */
  private readonly bindingSections = new Map<SupportedAgentType, Promise<unknown>>();

  private serialized<T>(key: SupportedAgentType, operation: () => Promise<T>): Promise<T> {
    const prior = this.bindingSections.get(key) ?? Promise.resolve();
    const result = prior.then(operation, operation);
    const stored: Promise<unknown> = result.catch(() => undefined);
    this.bindingSections.set(key, stored);
    void stored.then(() => {
      if (this.bindingSections.get(key) === stored) {
        this.bindingSections.delete(key);
      }
    });
    return result;
  }

  constructor(
    private readonly dependencies: {
      userControl: UserControl;
      probes: Partial<Record<SupportedAgentType, CodexProbes>>;
      sessions: AgentSessionStore;
      credentials: SecureCredentialStore;
      /** Narrow read of current DataUsePermission (DataLifecycle). */
      dataUsesProvider: () => DataUsePermissionView[];
    },
  ) {}

  /** Core restart bumps the epoch: all open generations close. */
  beginCoreEpoch(): void {
    this.dependencies.sessions.closeAllOpen();
  }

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
        defaultProjectId: connection.defaultProjectId,
        projectMappings: this.dependencies.userControl.listAgentProjectMappings(
          connection.agentRegistrationId,
        ),
        observed: observedStateOf(detection, pluginStatus, descriptor, {
          binding: this.dependencies.userControl.getActiveLocalAgentBinding(
            connection.agentRegistrationId,
          ),
          hasOpenSession:
            this.dependencies.sessions.findOpen(connection.agentRegistrationId) !== null,
        }),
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
    const binding =
      connection === undefined
        ? null
        : this.dependencies.userControl.getActiveLocalAgentBinding(
            connection.agentRegistrationId,
          );
    const openSession =
      connection === undefined
        ? null
        : this.dependencies.sessions.findOpen(connection.agentRegistrationId);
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
      observed: observedStateOf(detection, pluginStatus, descriptor, {
        binding,
        hasOpenSession: openSession !== null,
      }),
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
      binding:
        binding === null
          ? 'missing'
          : detection.codexInstallationId !== null &&
              binding.agentInstallationId !== detection.codexInstallationId
            ? 'conflict'
            : 'active',
      sessionGeneration: openSession?.generation ?? null,
    };
  }

  /**
   * Content-free bootstrap handshake (SessionStart path). Establishes or
   * repairs the LocalAgentBinding, opens/reuses the current AgentSession
   * generation and returns the Keychain account the bridge reads the binding
   * secret from. Never touches user content.
   */
  async handleBootstrapHandshake(
    request: BootstrapHandshakeRequest,
  ): Promise<BootstrapHandshakeResponse> {
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentType === request.agentType);
    if (connection === undefined) {
      throw new LocalAgentGatewayNotSynced();
    }
    const dataUses = this.dependencies.dataUsesProvider();
    const base = {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      preference: connection.preference,
      dataUses,
    } as const;

    if (connection.preference === 'disabled') {
      return {
        ...base,
        outcome: 'AGENT_DISABLED',
        reasonCode: 'AGENT_DISABLED',
        bindingKeychainAccount: null,
        sessionGeneration: null,
      };
    }

    // Binding + session establishment is serialized per agent inside the
    // single core process (the only writer), so concurrent first handshakes
    // cannot split the Keychain secret from the database fingerprint.
    return this.serialized(request.agentType, async () => {
      let binding = this.dependencies.userControl.getActiveLocalAgentBinding(
        connection.agentRegistrationId,
      );
      let reasonCode: 'BINDING_AUTO_REPAIRED' | null = null;

      if (
        binding !== null &&
        binding.agentInstallationId !== request.codexInstallationId
      ) {
        return {
          ...base,
          outcome: 'REBIND_REQUIRED' as const,
          reasonCode: 'BINDING_CONFLICT' as const,
          bindingKeychainAccount: null,
          sessionGeneration: null,
        };
      }

    if (binding === null) {
      const keychainAccount = `binding-${connection.agentRegistrationId}`;
      const secret = randomBytes(32).toString('base64url');
      // A leftover secret under this account with no active binding is
      // orphaned; replace it instead of failing the handshake.
      await this.dependencies.credentials.delete(AGENT_BINDING_CREDENTIAL_SERVICE, keychainAccount);
      await this.dependencies.credentials.create(
        AGENT_BINDING_CREDENTIAL_SERVICE,
        keychainAccount,
        secret,
      );
      binding = this.dependencies.userControl.createLocalAgentBinding({
        agentRegistrationId: connection.agentRegistrationId,
        agentInstallationId: request.codexInstallationId,
        keychainAccount,
        secretHash: sha256Hex(secret),
      });
    } else {
      const secret = await this.dependencies.credentials.read(
        AGENT_BINDING_CREDENTIAL_SERVICE,
        binding.keychainAccount,
      );
      if (secret === null || sha256Hex(secret) !== binding.secretHash) {
        // Same known installation with no identity conflict: auto-repair a
        // lost or fingerprint-mismatched secret (a crash between Keychain
        // write and hash persist leaves them mismatched) instead of asking
        // the user for a "reconnect key".
        const regenerated = randomBytes(32).toString('base64url');
        await this.dependencies.credentials.delete(
          AGENT_BINDING_CREDENTIAL_SERVICE,
          binding.keychainAccount,
        );
        await this.dependencies.credentials.create(
          AGENT_BINDING_CREDENTIAL_SERVICE,
          binding.keychainAccount,
          regenerated,
        );
        this.dependencies.userControl.replaceLocalAgentBindingSecretHash(
          binding.bindingId,
          sha256Hex(regenerated),
        );
        reasonCode = 'BINDING_AUTO_REPAIRED';
      }
    }

      const session = this.ensureOpenSession(connection.agentRegistrationId);
      this.dependencies.sessions.recordNativeSession(
        session.agentSessionId,
        request.nativeSessionId,
      );

      return {
        ...base,
        outcome: 'CONNECTED' as const,
        reasonCode,
        bindingKeychainAccount: binding.keychainAccount,
        sessionGeneration: session.generation,
      };
    });
  }

  /** Exchange-path reconcile for an established binding (token-authenticated). */
  async handleExchangeHandshake(
    request: ExchangeHandshakeRequest,
    presentedSecret: string | undefined,
  ): Promise<ExchangeHandshakeResponse> {
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentType === request.agentType);
    if (connection === undefined) {
      throw new LocalAgentGatewayNotSynced();
    }
    const binding = this.authenticateBinding(connection.agentRegistrationId, presentedSecret);
    if (connection.preference === 'disabled') {
      throw new AgentConnectionDisabled();
    }
    const session = this.ensureOpenSession(connection.agentRegistrationId);
    this.dependencies.sessions.recordNativeSession(
      session.agentSessionId,
      request.nativeSessionId,
    );
    return {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      preference: connection.preference,
      sessionGeneration: session.generation,
      dataUses: this.dependencies.dataUsesProvider(),
    };
  }

  /**
   * The default-deny boundary (F0-06). Content-free by construction: the
   * bridge asks with identity and project hints only. Nothing here persists
   * the turn identity, content, digests or reversible summaries; denial
   * leaves no trace of the turn.
   */
  async handleExchangePreflight(
    request: ExchangePreflightRequest,
    presentedSecret: string | undefined,
  ): Promise<ExchangePreflightResponse> {
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentType === request.agentType);
    if (connection === undefined) {
      throw new LocalAgentGatewayNotSynced();
    }
    this.authenticateBinding(connection.agentRegistrationId, presentedSecret);

    const base = {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      projectResolution: null,
      projectId: null,
      captureEligible: false,
      contextEligible: false,
      captureGeneration: null,
      contextGeneration: null,
      userAction: null,
    } as const;

    if (connection.preference === 'disabled') {
      return { ...base, outcome: 'AGENT_DISABLED' };
    }

    const isContentEvent =
      request.eventKind === 'USER_PROMPT_SUBMITTED' ||
      request.eventKind === 'ASSISTANT_STOP_OBSERVED';
    if (isContentEvent && request.nativeTurnId === null) {
      return { ...base, outcome: 'CODEX_NATIVE_TURN_ID_MISSING' };
    }

    const resolution = this.dependencies.userControl.resolveAgentProject({
      agentRegistrationId: connection.agentRegistrationId,
      nativeSessionId: request.nativeSessionId,
      cwd: request.projectHint?.cwd,
    });
    if (resolution.outcome === 'AMBIGUOUS') {
      return {
        ...base,
        outcome: 'PROJECT_AMBIGUOUS',
        projectResolution: 'AMBIGUOUS',
        userAction: PREFLIGHT_USER_ACTIONS.PROJECT_AMBIGUOUS,
      };
    }
    if (resolution.outcome === 'UNBOUND') {
      return {
        ...base,
        outcome: 'PROJECT_UNBOUND',
        projectResolution: 'UNBOUND',
        userAction: PREFLIGHT_USER_ACTIONS.PROJECT_UNBOUND,
      };
    }

    const permissions = this.dependencies.dataUsesProvider();
    const capture = permissions.find((entry) => entry.useKind === 'NEW_CONVERSATION_CAPTURE');
    const context = permissions.find((entry) => entry.useKind === 'CONTEXT_DELIVERY');
    const captureGranted = capture?.state === 'granted';
    const contextGranted = context?.state === 'granted';

    // Denial must not create anything: only an already-open session gets its
    // native-session last-seen refreshed; a denied preflight never opens a
    // new generation.
    const openSession = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    if (openSession !== null) {
      this.dependencies.sessions.recordNativeSession(
        openSession.agentSessionId,
        request.nativeSessionId,
      );
    }

    return {
      ...base,
      outcome: captureGranted || contextGranted ? 'ELIGIBLE' : 'DATA_USE_DENIED',
      projectResolution: resolution.outcome,
      projectId: resolution.projectId,
      captureEligible: captureGranted,
      contextEligible: contextGranted,
      captureGeneration: captureGranted ? (capture?.generation ?? null) : null,
      contextGeneration: contextGranted ? (context?.generation ?? null) : null,
    };
  }

  private authenticateBinding(
    agentRegistrationId: string,
    presentedSecret: string | undefined,
  ): LocalAgentBinding {
    const binding = this.dependencies.userControl.getActiveLocalAgentBinding(agentRegistrationId);
    if (
      binding === null ||
      presentedSecret === undefined ||
      sha256Hex(presentedSecret) !== binding.secretHash
    ) {
      throw new AgentBindingInvalid();
    }
    return binding;
  }

  /**
   * User-confirmed rebind: revoke the current binding, delete its secret and
   * close open generations. The next handshake establishes a fresh binding.
   */
  async rebindAgent(agentRegistrationId: string): Promise<void> {
    await this.serialized('codex', async () => {
      const binding = this.dependencies.userControl.getActiveLocalAgentBinding(agentRegistrationId);
      if (binding !== null) {
        this.dependencies.userControl.revokeLocalAgentBinding(binding.bindingId);
        await this.dependencies.credentials.delete(
          AGENT_BINDING_CREDENTIAL_SERVICE,
          binding.keychainAccount,
        );
      }
      this.dependencies.sessions.closeOpen(agentRegistrationId);
    });
  }

  /** Closing the switch terminates open generations; the binding is kept. */
  handlePreferenceDisabled(agentRegistrationId: string): void {
    this.dependencies.sessions.closeOpen(agentRegistrationId);
  }

  private ensureOpenSession(agentRegistrationId: string): AgentSessionRecord {
    return (
      this.dependencies.sessions.findOpen(agentRegistrationId) ??
      this.dependencies.sessions.openNext(agentRegistrationId, randomUUID())
    );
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
        codexInstallationId: null,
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
        codexInstallationId: null,
      };
    }
  }

  private async safeProbePlugin(
    descriptor: SupportedAgentDescriptor,
    probe: CodexPluginProbe | undefined,
  ): Promise<CodexPluginStatus> {
    if (probe === undefined) {
      return {
        ...PLUGIN_NOT_PROBED,
        error: `no plugin probe registered for ${descriptor.agentType}`,
      };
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

export class AgentConnectionDisabled extends Error {
  readonly code = 'AGENT_DISABLED';

  constructor() {
    super('The AgentConnectionPreference is disabled');
    this.name = 'AgentConnectionDisabled';
  }
}
