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
  type ConnectorAcceptance,
  type ConnectorEventEnvelope,
  type ContextDeliveryRequest,
  type ContextDeliveryResponse,
} from '@sapilume/contracts/connector-contract';
import type { DataUsePermissionView } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { sourceTargetKey } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type {
  LocalAgentBinding,
  SupportedAgentType,
} from '../../modules/user-control/user-control-contract.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { ConnectorInboxRecord } from '../../adapters/sqlite/connector-inbox-repository.js';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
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

/** Narrow store port for the ConnectorInbox (lag_*). */
export interface ConnectorInboxStore {
  insertAccepted(input: {
    identityKey: string;
    agentRegistrationId: string;
    agentSessionGeneration: number;
    projectId: string;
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
  }): ConnectorInboxRecord;
  get(inboxId: string): ConnectorInboxRecord | null;
  findByIdentityKey(identityKey: string): ConnectorInboxRecord | null;
  findStopByBridgeRequest(
    agentRegistrationId: string,
    nativeTurnId: string,
    bridgeRequestId: string,
  ): ConnectorInboxRecord | null;
  maxStopCycleForTurn(agentRegistrationId: string, nativeTurnId: string): number;
  pendingVolume(): { rows: number; payloadBytes: number };
  markCommitted(inboxId: string, sourceRevisionId: string, sourceGeneration: number): void;
  markDiscarded(inboxId: string): void;
  markFailedTerminal(inboxId: string): void;
  applyTombstone(agentRegistrationId: string, nativeSessionId: string, generation: number): void;
}

/** Narrow store port for durable jobs (app_durable_jobs). */
export interface DurableJobStore {
  enqueue(kind: 'connector-inbox-drain', referenceId: string): string;
}

/** Narrow DataLifecycle reads for the gateway. */
export interface GatewayDataLifecyclePort {
  getPermissions(): DataUsePermissionView[];
  deletionBarrierFor(
    targetType: 'source',
    targetKey: string,
  ): { generation: number; sourceGeneration: number } | null;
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

/** Versioned content digest (algorithm prefix) for identity/conflict checks. */
function toWireDeliveryOutcome(
  outcome: 'EMPTY_NO_CONSUMER' | 'DELIVERED_EMPTY' | 'DENIED' | 'TIMEOUT' | 'LIMIT_EXCEEDED',
): ContextDeliveryResponse['outcome'] {
  // 1:1 mapping: the stored receipt reason is reported exactly as recorded.
  return outcome;
}

function sha256Hex(secret: string): string {
  return `sha256:${createHash('sha256').update(secret, 'utf8').digest('hex')}`;
}

function userFragmentIdentityKey(envelope: ConnectorEventEnvelope): string {
  return [
    'codex',
    envelope.codexInstallationId,
    envelope.nativeSessionId,
    envelope.nativeTurnId,
    'USER_PROMPT_SUBMITTED',
  ].join('\u0000');
}

function stopObservationIdentityKey(envelope: ConnectorEventEnvelope, stopCycle: number): string {
  return [
    'codex',
    envelope.codexInstallationId,
    envelope.nativeSessionId,
    envelope.nativeTurnId,
    'ASSISTANT_STOP_OBSERVED',
    String(stopCycle),
  ].join('\u0000');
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
      inbox: ConnectorInboxStore;
      jobs: DurableJobStore;
      sourceEvidence: SourceEvidence;
      agentRuntime: AgentRuntime;
      dataLifecycle: GatewayDataLifecyclePort;
      limits: { inboxMaxPendingEvents: number; inboxMaxPendingPayloadBytes: number };
      database: SqliteDatabase;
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

      // The preference may have flipped while this handshake awaited the
      // Keychain: re-check after the last await so a disabled agent never
      // ends up with a freshly opened generation.
      const currentPreference = this.dependencies.userControl
        .listAgentConnections()
        .find((entry) => entry.agentType === request.agentType)?.preference;
      if (currentPreference !== 'enabled') {
        return {
          ...base,
          preference: currentPreference ?? 'disabled',
          outcome: 'AGENT_DISABLED' as const,
          reasonCode: 'AGENT_DISABLED' as const,
          bindingKeychainAccount: null,
          sessionGeneration: null,
        };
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
    let captureGranted = capture?.state === 'granted';
    const contextGranted = context?.state === 'granted';

    // A Stop observation stays eligible while its turn is in flight, even if
    // capture was revoked after the user fragment was accepted — but never
    // for a fragment the deletion barrier already tombstoned.
    if (request.eventKind === 'ASSISTANT_STOP_OBSERVED') {
      const fragment = this.dependencies.inbox.findByIdentityKey(
        [
          'codex',
          request.codexInstallationId,
          request.nativeSessionId,
          request.nativeTurnId,
          'USER_PROMPT_SUBMITTED',
        ].join('\u0000'),
      );
      // Stop eligibility: never for a tombstoned turn; otherwise when
      // capture is granted or the turn is still in flight.
      const inFlight =
        fragment !== null && (fragment.status === 'accepted' || fragment.status === 'committed');
      const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
        'source',
        sourceTargetKey(connection.agentRegistrationId, request.nativeSessionId),
      );
      const tombstoned =
        barrier !== null &&
        fragment !== null &&
        (fragment.status === 'discarded' ||
          fragment.deletionGenerationObserved < barrier.generation);
      captureGranted = !tombstoned && (captureGranted || inFlight);
    }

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

  /**
   * The bounded F0 context seam. Only a turn with CONTEXT_DELIVERY granted
   * produces a persistent RunCoordinationRecord; every other path returns a
   * typed outcome without persisting any turn identity.
   */
  async handleContextDelivery(
    request: ContextDeliveryRequest,
    presentedSecret: string | undefined,
  ): Promise<ContextDeliveryResponse> {
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentType === 'codex');
    if (connection === undefined) {
      throw new LocalAgentGatewayNotSynced();
    }
    this.authenticateBinding(connection.agentRegistrationId, presentedSecret);

    const base = {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      contextText: null,
      runId: null,
    } as const;

    // A replay of a turn with a frozen result returns it exactly, even if
    // permissions or preference changed afterwards (revocation is
    // prospective, never retroactive).
    const existing = this.dependencies.agentRuntime.findRunForTurn(
      connection.agentRegistrationId,
      request.nativeSessionId,
      request.nativeTurnId,
    );
    if (existing !== null) {
      return {
        ...base,
        outcome: toWireDeliveryOutcome(existing.delivery.outcome),
        runId: existing.record.runId,
      };
    }

    if (connection.preference === 'disabled') {
      return { ...base, outcome: 'AGENT_DISABLED' };
    }

    const resolution = this.dependencies.userControl.resolveAgentProject({
      agentRegistrationId: connection.agentRegistrationId,
      nativeSessionId: request.nativeSessionId,
      cwd: request.projectHint?.cwd,
    });
    if (resolution.outcome === 'AMBIGUOUS') {
      return { ...base, outcome: 'PROJECT_AMBIGUOUS' };
    }
    if (resolution.outcome === 'UNBOUND') {
      return { ...base, outcome: 'PROJECT_UNBOUND' };
    }

    const permissions = this.dependencies.dataUsesProvider();
    const context = permissions.find((entry) => entry.useKind === 'CONTEXT_DELIVERY');
    if (context?.state !== 'granted') {
      return { ...base, outcome: 'NOT_ELIGIBLE' };
    }

    const session = this.ensureOpenSession(connection.agentRegistrationId);
    const { record, delivery, content } =
      await this.dependencies.agentRuntime.beginTurnAndDeliverContext({
        agentRegistrationId: connection.agentRegistrationId,
        agentSessionGeneration: session.generation,
        projectId: resolution.projectId,
        nativeSessionId: request.nativeSessionId,
        nativeTurnId: request.nativeTurnId,
        contextPermissionGeneration: context.generation,
      });
    return {
      ...base,
      outcome: toWireDeliveryOutcome(delivery.outcome),
      contextText: content,
      runId: record.runId,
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
   * Durable acceptance of one content event (F0-07). Everything is re-checked
   * here: binding, preference, project resolution, current data eligibility,
   * deletion barrier, idempotency and backpressure. The payload only enters
   * the inbox after all of them pass; acceptance and its durable job commit
   * in one transaction.
   */
  async handleExchangeEvent(
    envelope: ConnectorEventEnvelope,
    presentedSecret: string | undefined,
  ): Promise<ConnectorAcceptance> {
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentType === 'codex');
    if (connection === undefined) {
      throw new LocalAgentGatewayNotSynced();
    }
    this.authenticateBinding(connection.agentRegistrationId, presentedSecret);

    const denied = (
      outcome: ConnectorAcceptance['outcome'],
      extra: Partial<Pick<ConnectorAcceptance, 'inboxId' | 'stopCycle'>> = {},
    ): ConnectorAcceptance => ({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome,
      inboxId: null,
      stopCycle: null,
      ...extra,
    });

    if (connection.preference === 'disabled') {
      return denied('AGENT_DISABLED');
    }

    const resolution = this.dependencies.userControl.resolveAgentProject({
      agentRegistrationId: connection.agentRegistrationId,
      nativeSessionId: envelope.nativeSessionId,
      cwd: envelope.projectHint?.cwd,
    });
    if (resolution.outcome === 'AMBIGUOUS') {
      return denied('PROJECT_AMBIGUOUS');
    }
    if (resolution.outcome === 'UNBOUND') {
      return denied('PROJECT_UNBOUND');
    }

    const permissions = this.dependencies.dataLifecycle.getPermissions();
    const capture = permissions.find((entry) => entry.useKind === 'NEW_CONVERSATION_CAPTURE');
    const captureGranted = capture?.state === 'granted';
    const targetKey = sourceTargetKey(connection.agentRegistrationId, envelope.nativeSessionId);
    const barrier = this.dependencies.dataLifecycle.deletionBarrierFor('source', targetKey);
    const fragmentKey = userFragmentIdentityKey(envelope);

    if (envelope.eventKind === 'USER_PROMPT_SUBMITTED') {
      if (!captureGranted) {
        return denied('DATA_USE_DENIED');
      }
    } else {
      // A Stop observation joins an in-flight turn whose user fragment was
      // accepted before any revocation; a tombstoned fragment can never be
      // appended to again.
      const fragment = this.dependencies.inbox.findByIdentityKey(fragmentKey);
      const inFlight =
        fragment !== null && (fragment.status === 'accepted' || fragment.status === 'committed');
      if (!captureGranted && !inFlight) {
        return denied('DATA_USE_DENIED');
      }
      // The fragment belongs to a tombstoned generation when its observed
      // deletion generation predates the barrier — committed or not.
      if (
        barrier !== null &&
        fragment !== null &&
        (fragment.status === 'discarded' ||
          fragment.deletionGenerationObserved < barrier.generation)
      ) {
        return denied('DISCARDED_DELETED_GENERATION');
      }
    }

    let stopCycle: number | null = null;
    if (envelope.eventKind === 'USER_PROMPT_SUBMITTED') {
      const existing = this.dependencies.inbox.findByIdentityKey(fragmentKey);
      if (existing !== null) {
        const sameContent = existing.payloadSha256 === sha256Hex(envelope.payload);
        return sameContent
          ? denied('NO_CHANGE_IDEMPOTENT', { inboxId: existing.inboxId })
          : denied('SOURCE_EVENT_CONFLICT');
      }
    } else {
      const replay = this.dependencies.inbox.findStopByBridgeRequest(
        connection.agentRegistrationId,
        envelope.nativeTurnId,
        envelope.bridgeRequestId,
      );
      if (replay !== null) {
        if (replay.payloadSha256 !== sha256Hex(envelope.payload)) {
          return denied('SOURCE_EVENT_CONFLICT');
        }
        return denied('NO_CHANGE_IDEMPOTENT', {
          inboxId: replay.inboxId,
          stopCycle: replay.stopCycle,
        });
      }
      // Cycles are assigned from the max across every row of the turn:
      // failed or discarded rows never free a cycle for reuse.
      stopCycle = this.dependencies.inbox.maxStopCycleForTurn(
        connection.agentRegistrationId,
        envelope.nativeTurnId,
      ) + 1;
    }

    const volume = this.dependencies.inbox.pendingVolume();
    if (
      volume.rows >= this.dependencies.limits.inboxMaxPendingEvents ||
      volume.payloadBytes + Buffer.byteLength(envelope.payload, 'utf8') >
        this.dependencies.limits.inboxMaxPendingPayloadBytes
    ) {
      return denied('CAPTURE_BACKPRESSURE');
    }

    const session = this.ensureOpenSession(connection.agentRegistrationId);
    const payloadSha256 = sha256Hex(envelope.payload);
    const accepted = this.dependencies.database.transaction(() => {
      const row = this.dependencies.inbox.insertAccepted({
        identityKey:
          envelope.eventKind === 'USER_PROMPT_SUBMITTED'
            ? fragmentKey
            : stopObservationIdentityKey(envelope, stopCycle as number),
        agentRegistrationId: connection.agentRegistrationId,
        agentSessionGeneration: session.generation,
        projectId: resolution.projectId,
        eventKind: envelope.eventKind,
        nativeSessionId: envelope.nativeSessionId,
        nativeTurnId: envelope.nativeTurnId,
        stopCycle,
        stopHookActive: envelope.stopHookActive,
        bridgeRequestId: envelope.bridgeRequestId,
        payloadSha256,
        payload: envelope.payload,
        permissionGeneration: capture?.generation ?? 0,
        deletionGenerationObserved: barrier?.generation ?? 0,
      });
      this.dependencies.jobs.enqueue('connector-inbox-drain', row.inboxId);
      return row;
    });

    return {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome: 'ACCEPTED',
      inboxId: accepted.inboxId,
      stopCycle,
    };
  }

  /**
   * Drains one accepted inbox row into SourceEvidence. The deletion barrier
   * is re-checked inside the same transaction: content accepted before a
   * deletion can drain, content from a deleted generation never comes back.
   */
  drainInboxEvent(inboxId: string): 'committed' | 'discarded' | 'noop' {
    const row = this.dependencies.inbox.get(inboxId);
    if (row === null || row.status !== 'accepted') {
      return 'noop';
    }
    return this.dependencies.database.transaction(() => {
      const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
        'source',
        sourceTargetKey(row.agentRegistrationId, row.nativeSessionId),
      );
      if (barrier !== null && barrier.generation > row.deletionGenerationObserved) {
        this.dependencies.inbox.markDiscarded(inboxId);
        return 'discarded' as const;
      }
      if (row.payload === null) {
        // An accepted row without payload is corrupt; fail terminally.
        this.dependencies.inbox.markFailedTerminal(inboxId);
        return 'noop' as const;
      }
      const result = this.dependencies.sourceEvidence.commitEvent({
        agentRegistrationId: row.agentRegistrationId,
        nativeSessionId: row.nativeSessionId,
        nativeTurnId: row.nativeTurnId,
        eventKind: row.eventKind,
        payload: row.payload,
        payloadSha256: row.payloadSha256,
        stopCycle: row.stopCycle,
        stopHookActive: row.stopHookActive,
      });
      this.dependencies.inbox.markCommitted(
        inboxId,
        result.sourceRevisionId,
        result.sourceGeneration,
      );
      return 'committed' as const;
    });
  }

  /** LifecycleParticipant: drop or clean every inbox row of a deleted source. */
  propagateSourceDeletion(
    agentRegistrationId: string,
    nativeSessionId: string,
    _maxSourceGeneration: number,
  ): void {
    const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
      'source',
      sourceTargetKey(agentRegistrationId, nativeSessionId),
    );
    if (barrier !== null) {
      this.dependencies.inbox.applyTombstone(
        agentRegistrationId,
        nativeSessionId,
        barrier.generation,
      );
    }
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
