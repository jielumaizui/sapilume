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
  type ContextReplayRequest,
  type SessionEndedRequest,
  type SessionEndedResponse,
} from '@sapilume/contracts/connector-contract';
import type {
  DataEligibility,
  DataEligibilityRequest,
} from '../../modules/data-lifecycle/data-lifecycle.js';
import { sourceTargetKey } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type {
  LocalAgentBinding,
  SupportedAgentType,
} from '../../modules/user-control/user-control-contract.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { SourceIngestion } from '../../application/source-ingestion.js';
import {
  AgentRuntimeCommitRejected,
  type AgentRuntime,
} from '../../modules/agent-runtime/agent-runtime.js';
import {
  ConnectorTurnStale,
  type ConnectorTurns,
} from '../../modules/connector-turn/connector-turn.js';
import type {
  ConnectorTurnRecord,
  ConversationIdentity,
} from '../../modules/connector-turn/connector-turn-contract.js';
import {
  ConnectorInboxStateCorrupt,
  type ConnectorInboxClaim,
  type ConnectorInboxRecord,
} from '../../adapters/sqlite/connector-inbox-repository.js';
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

/** Narrow DataLifecycle reads for the gateway. */
export interface GatewayDataLifecyclePort {
  /** Scoped default-deny check; the gateway never caches or derives eligibility. */
  checkEligibility(request: DataEligibilityRequest): DataEligibility;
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
  observeNativeSession(agentRegistrationId: string, nativeSessionId: string): AgentSessionRecord;
  endNativeSession(agentRegistrationId: string, nativeSessionId: string): boolean;
  openNext(
    agentRegistrationId: string,
    connectorInstallationId: string,
    agentSessionId: string,
    nativeSessionId: string,
  ): AgentSessionRecord;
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

function conversationIdentityForTurn(turn: ConnectorTurnRecord): ConversationIdentity {
  return {
    turnId: turn.turnId,
    agentRegistrationId: turn.agentRegistrationId,
    connectorInstallationId: turn.connectorInstallationId,
    nativeSessionId: turn.nativeSessionId,
    nativeTurnId: turn.nativeTurnId,
    projectId: turn.projectId,
  };
}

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

/** Versioned content digest (algorithm prefix) for identity/conflict checks. */
function toWireDeliveryOutcome(
  outcome:
    | 'DELIVERED'
    | 'TRUNCATED'
    | 'DELIVERED_EMPTY'
    | 'DENIED'
    | 'TIMEOUT'
    | 'LIMIT_EXCEEDED',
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

function stopObservationIdentityKey(envelope: ConnectorEventEnvelope): string {
  return [
    'codex',
    envelope.codexInstallationId,
    envelope.nativeSessionId,
    envelope.nativeTurnId,
    'ASSISTANT_STOP_OBSERVED',
    envelope.bridgeRequestId,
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
      bindingCredentialAccount: (agentType: SupportedAgentType) => string;
      inbox: ConnectorInboxStore;
      sourceEvidence: SourceEvidence;
      /** Accepted events drain through the application ingestion path. */
      sourceIngestion: SourceIngestion;
      turns: ConnectorTurns;
      agentRuntime: AgentRuntime;
      dataLifecycle: GatewayDataLifecyclePort;
      limits: { inboxMaxPendingEvents: number; inboxMaxPendingPayloadBytes: number };
      /** Durable claim lease for inbox drains; restart recovery recycles only expired leases. */
      claimLeaseMs: number;
      database: SqliteDatabase;
      /**
       * F1-06: runs inside the capture transaction after a COMMITTED event —
       * the automatic-coverage wake and the Hook explicit-intent submit are
       * part of the same owner-work handoff; replay never re-fires it.
       */
      conversationCommitHook?:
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
    },
  ) {}

  /** Core restart bumps the epoch: all open generations close. */
  beginCoreEpoch(): void {
    this.dependencies.sessions.closeAllOpen();
    this.dependencies.turns.closeAllOpen();
    this.purgeClosedTurnRuntimeState();
  }

  async syncCatalog(options: {
    initialDeploymentSync: boolean;
    onCommit?: (() => void) | undefined;
  }): Promise<void> {
    const observations: Array<{
      descriptor: SupportedAgentDescriptor;
      detection: CodexProbeResult;
      pluginStatus: CodexPluginStatus;
      defaultPreference: 'enabled' | 'disabled';
    }> = [];
    for (const descriptor of SUPPORTED_AGENT_CATALOG) {
      const probes = this.dependencies.probes[descriptor.agentType];
      const [detection, pluginStatus] = await Promise.all([
        this.safeProbeInstallation(descriptor, probes?.installation),
        this.safeProbePlugin(descriptor, probes?.plugin),
      ]);
      const usable =
        detection.codexInstallationIdError === null &&
        classifyDetection(detection, descriptor).usable;
      const defaultPreference =
        options.initialDeploymentSync && usable ? 'enabled' : 'disabled';
      observations.push({ descriptor, detection, pluginStatus, defaultPreference });
    }
    this.dependencies.database.transaction(() => {
      for (const observation of observations) {
        this.dependencies.userControl.registerAgent(
          observation.descriptor.agentType,
          observation.defaultPreference,
        );
      }
      options.onCommit?.();
    });
    // Publish observed memory only after every durable commit participant
    // succeeded; a failed support write cannot leave a half-reprobed view.
    for (const observation of observations) {
      this.detections.set(observation.descriptor.agentType, observation.detection);
      this.pluginStatuses.set(
        observation.descriptor.agentType,
        observation.pluginStatus,
      );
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
          session: this.dependencies.sessions.findOpen(connection.agentRegistrationId),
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
        session: openSession,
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
    // v9: no global dataUses projection crosses this wire. Scoped eligibility
    // is decided per preflight/exchange by the core, never cached here.
    const base = {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      preference: connection.preference,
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
      const observedPluginDefinitionDigest =
        this.pluginStatuses.get(request.agentType)?.definitionDigest ?? null;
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
      const keychainAccount = this.dependencies.bindingCredentialAccount(request.agentType);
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
        observedPluginDefinitionDigest,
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
        this.dependencies.userControl.replaceLocalAgentBindingCredential(
          binding.bindingId,
          binding.keychainAccount,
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

      if (
        observedPluginDefinitionDigest !== null &&
        binding.observedPluginDefinitionDigest !== observedPluginDefinitionDigest
      ) {
        binding = this.dependencies.userControl.observeLocalAgentBindingPluginDefinition(
          binding.bindingId,
          observedPluginDefinitionDigest,
        );
      }

      const session = this.ensureOpenSession(
        connection.agentRegistrationId,
        request.codexInstallationId,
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
    this.authenticateBinding(
      connection.agentRegistrationId,
      request.codexInstallationId,
      presentedSecret,
    );
    if (connection.preference === 'disabled') {
      throw new AgentConnectionDisabled();
    }
    const session = this.ensureOpenSession(
      connection.agentRegistrationId,
      request.codexInstallationId,
      request.nativeSessionId,
    );
    return {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      preference: connection.preference,
      sessionGeneration: session.generation,
    };
  }

  /** SessionEnd closes this native lifecycle and its canonical open turn; it never opens one. */
  handleSessionEnded(request: SessionEndedRequest): SessionEndedResponse {
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentType === request.agentType);
    if (connection === undefined) {
      throw new LocalAgentGatewayNotSynced();
    }
    if (connection.preference === 'disabled') {
      return { contractVersion: CONNECTOR_CONTRACT_VERSION, outcome: 'AGENT_DISABLED' };
    }
    const binding = this.dependencies.userControl.getActiveLocalAgentBinding(
      connection.agentRegistrationId,
    );
    if (binding === null || binding.agentInstallationId !== request.codexInstallationId) {
      return { contractVersion: CONNECTOR_CONTRACT_VERSION, outcome: 'REBIND_REQUIRED' };
    }
    const sessionEnded = this.dependencies.sessions.endNativeSession(
      connection.agentRegistrationId,
      request.nativeSessionId,
    );
    const openTurn = this.dependencies.turns.findLatestOpenForNativeSession({
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: request.codexInstallationId,
      nativeSessionId: request.nativeSessionId,
    });
    if (!sessionEnded && openTurn === null) {
      return { contractVersion: CONNECTOR_CONTRACT_VERSION, outcome: 'NO_OPEN_TURN' };
    }
    if (openTurn !== null) {
      this.dependencies.turns.closeOpenForNativeSession({
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: request.codexInstallationId,
        nativeSessionId: request.nativeSessionId,
      });
    }
    this.purgeClosedTurnRuntimeState();
    return { contractVersion: CONNECTOR_CONTRACT_VERSION, outcome: 'ENDED' };
  }

  /** Read-only admission check for Core-owned native-session exit observation. */
  isNativeSessionActive(
    request: Pick<
      SessionEndedRequest,
      'agentType' | 'codexInstallationId' | 'nativeSessionId'
    >,
  ): boolean {
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentType === request.agentType);
    if (connection === undefined || connection.preference === 'disabled') return false;
    const binding = this.dependencies.userControl.getActiveLocalAgentBinding(
      connection.agentRegistrationId,
    );
    if (binding?.agentInstallationId !== request.codexInstallationId) return false;
    const session = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    return session?.activeNativeSessionIds.includes(request.nativeSessionId) ?? false;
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
    this.authenticateBinding(
      connection.agentRegistrationId,
      request.codexInstallationId,
      presentedSecret,
    );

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

    const openSession = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    const existingTurn =
      request.nativeTurnId === null ||
      openSession === null ||
      openSession.connectorInstallationId !== request.codexInstallationId
        ? null
        : this.dependencies.turns.findOpen(
            {
              agentRegistrationId: connection.agentRegistrationId,
              connectorInstallationId: request.codexInstallationId,
              nativeSessionId: request.nativeSessionId,
              nativeTurnId: request.nativeTurnId,
            },
            openSession.generation,
          );
    const resolution =
      existingTurn === null
        ? this.dependencies.userControl.resolveAgentProject({
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: request.codexInstallationId,
            nativeSessionId: request.nativeSessionId,
            cwd: request.projectHint?.cwd,
          })
        : {
            outcome: existingTurn.projectResolution,
            projectId: existingTurn.projectId,
          };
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

    const eligibilityScope = {
      userId: this.dependencies.userControl.getState().userId,
      agentRegistrationId: connection.agentRegistrationId,
      projectId: resolution.projectId,
      sourceId: null,
      operationId: null,
      processingLocation: null,
      providerId: null,
      profileGeneration: null,
    } as const;
    const capture = this.dependencies.dataLifecycle.checkEligibility({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      scope: eligibilityScope,
    });
    const context = this.dependencies.dataLifecycle.checkEligibility({
      useKind: 'CONTEXT_DELIVERY',
      scope: eligibilityScope,
    });
    let captureGranted = capture.eligible;
    const contextGranted = context.eligible;

    // A Stop observation stays eligible while its turn is in flight, even if
    // capture was revoked after the user fragment was accepted — but never
    // for a fragment the deletion barrier already tombstoned.
    if (request.eventKind === 'ASSISTANT_STOP_OBSERVED') {
      if (existingTurn === null || existingTurn.capturePermissionGeneration === null) {
        return {
          ...base,
          outcome: 'STALE_AGENT_SESSION',
          projectResolution: resolution.outcome,
          projectId: 'projectId' in resolution ? resolution.projectId : null,
        };
      }
      const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
        'source',
        sourceTargetKey(conversationIdentityForTurn(existingTurn)),
      );
      const tombstoned =
        barrier !== null &&
        existingTurn.deletionGenerationObserved < barrier.generation;
      captureGranted = !tombstoned;
    }

    return {
      ...base,
      outcome: captureGranted || contextGranted ? 'ELIGIBLE' : 'DATA_USE_DENIED',
      projectResolution: resolution.outcome,
      projectId: resolution.projectId,
      captureEligible: captureGranted,
      contextEligible: contextGranted,
      captureGeneration: captureGranted ? capture.generation : null,
      contextGeneration: contextGranted ? context.generation : null,
    };
  }

  /**
   * The bounded Context seam. Only a turn with CONTEXT_DELIVERY granted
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
    this.authenticateBinding(
      connection.agentRegistrationId,
      request.codexInstallationId,
      presentedSecret,
    );

    const base = {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      contextText: null,
      contextPackIdentity: null,
      runId: null,
      explanationSummary: null,
    } as const;

    if (connection.preference === 'disabled') {
      return { ...base, outcome: 'AGENT_DISABLED' };
    }

    const turnIdentity = {
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: request.codexInstallationId,
      nativeSessionId: request.nativeSessionId,
      nativeTurnId: request.nativeTurnId,
    };
    const knownTurn = this.dependencies.turns.find(turnIdentity);
    if (knownTurn?.state === 'DELETED') {
      return { ...base, outcome: 'DISCARDED_DELETED_GENERATION' };
    }
    if (knownTurn?.state === 'ENDED') {
      return { ...base, outcome: 'STALE_AGENT_SESSION' };
    }

    // A replay is valid only while the authoritative turn remains open. Its
    // content is read from Context by the frozen pack identity.
    const existing =
      knownTurn === null
        ? null
        : await this.dependencies.agentRuntime.findRunForTurn(knownTurn.turnId);
    if (existing !== null && knownTurn !== null) {
      const continuationOutcome = this.contextContinuationOutcome(knownTurn);
      if (continuationOutcome !== null) {
        return { ...base, outcome: continuationOutcome };
      }
      return {
        ...base,
        outcome: toWireDeliveryOutcome(existing.delivery.outcome),
        contextText: existing.content,
        contextPackIdentity: existing.delivery.contextPackIdentity,
        runId: existing.record.runId,
        explanationSummary: this.dependencies.agentRuntime.explanationSummary(existing.record, existing.delivery),
      };
    }

    const resolution =
      knownTurn === null
        ? this.dependencies.userControl.resolveAgentProject({
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: request.codexInstallationId,
            nativeSessionId: request.nativeSessionId,
            cwd: request.projectHint?.cwd,
          })
        : {
            outcome: knownTurn.projectResolution,
            projectId: knownTurn.projectId,
          };
    if (resolution.outcome === 'AMBIGUOUS') {
      return { ...base, outcome: 'PROJECT_AMBIGUOUS' };
    }
    if (resolution.outcome === 'UNBOUND') {
      return { ...base, outcome: 'PROJECT_UNBOUND' };
    }

    const context = this.dependencies.dataLifecycle.checkEligibility({
      useKind: 'CONTEXT_DELIVERY',
      scope: {
        userId: this.dependencies.userControl.getState().userId,
        agentRegistrationId: connection.agentRegistrationId,
        projectId: resolution.projectId,
        sourceId: null,
        operationId: null,
        processingLocation: null,
        providerId: null,
        profileGeneration: null,
      },
    });
    if (!context.eligible) {
      return { ...base, outcome: 'NOT_ELIGIBLE' };
    }

    const session = this.ensureOpenSession(
      connection.agentRegistrationId,
      request.codexInstallationId,
      request.nativeSessionId,
    );
    const barrier =
      knownTurn === null
        ? null
        : this.dependencies.dataLifecycle.deletionBarrierFor(
            'source',
            sourceTargetKey(conversationIdentityForTurn(knownTurn)),
          );
    let turn: ConnectorTurnRecord;
    try {
      turn = this.dependencies.turns.begin({
        ...turnIdentity,
        agentSessionGeneration: session.generation,
        projectId: resolution.projectId,
        projectResolution: resolution.outcome,
        capturePermissionGeneration: null,
        contextPermissionGeneration: context.generation,
        deletionGenerationObserved: barrier?.generation ?? 0,
      });
      // begin() closes the preceding native turn. Its Context coordination is
      // operational state, not history, so purge it at the transition itself.
      this.purgeClosedTurnRuntimeState();
    } catch (error) {
      if (error instanceof ConnectorTurnStale) {
        return { ...base, outcome: 'STALE_AGENT_SESSION' };
      }
      throw error;
    }
    let delivered: Awaited<ReturnType<AgentRuntime['beginTurnAndDeliverContext']>>;
    try {
      delivered = await this.dependencies.agentRuntime.beginTurnAndDeliverContext(
        {
          turnId: turn.turnId,
          userId: this.dependencies.userControl.getState().userId,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: request.codexInstallationId,
          agentSessionGeneration: session.generation,
          projectId: turn.projectId,
          nativeSessionId: request.nativeSessionId,
          nativeTurnId: request.nativeTurnId,
          contextPermissionGeneration: context.generation,
          deletionGenerationObserved: turn.deletionGenerationObserved,
          taskText: request.taskText,
          currentCwd: request.projectHint?.cwd ?? null,
        },
        () => this.contextContinuationOutcome(turn) === null,
      );
    } catch (error) {
      if (error instanceof AgentRuntimeCommitRejected) {
        return {
          ...base,
          outcome: this.contextContinuationOutcome(turn) ?? 'STALE_AGENT_SESSION',
        };
      }
      throw error;
    }
    const continuationOutcome = this.contextContinuationOutcome(turn);
    if (continuationOutcome !== null) {
      return { ...base, outcome: continuationOutcome };
    }
    const { record, delivery, content } = delivered;
    return {
      ...base,
      outcome: toWireDeliveryOutcome(delivery.outcome),
      contextText: content,
      contextPackIdentity: delivery.contextPackIdentity,
      runId: record.runId,
      explanationSummary: this.dependencies.agentRuntime.explanationSummary(record, delivery),
    };
  }

  /** Reads, but never rebuilds, the frozen pack of the one current open turn. */
  async handleContextReplay(
    request: ContextReplayRequest,
    presentedSecret: string | undefined,
  ): Promise<ContextDeliveryResponse> {
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentType === request.agentType);
    if (connection === undefined) {
      throw new LocalAgentGatewayNotSynced();
    }
    this.authenticateBinding(
      connection.agentRegistrationId,
      request.codexInstallationId,
      presentedSecret,
    );
    const base = {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      contextText: null,
      contextPackIdentity: null,
      runId: null,
      explanationSummary: null,
    } as const;
    if (connection.preference === 'disabled') {
      return { ...base, outcome: 'AGENT_DISABLED' };
    }
    const session = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    const turn = this.dependencies.turns.findLatestOpenForNativeSession({
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: request.codexInstallationId,
      nativeSessionId: request.nativeSessionId,
    });
    if (
      session === null ||
      session.connectorInstallationId !== request.codexInstallationId ||
      turn === null ||
      turn.agentSessionGeneration !== session.generation
    ) {
      return { ...base, outcome: 'STALE_AGENT_SESSION' };
    }
    const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
      'source',
      sourceTargetKey(conversationIdentityForTurn(turn)),
    );
    if (barrier !== null && turn.deletionGenerationObserved < barrier.generation) {
      return { ...base, outcome: 'DISCARDED_DELETED_GENERATION' };
    }
    const frozen = await this.dependencies.agentRuntime.findRunForTurn(turn.turnId);
    const continuationOutcome = this.contextContinuationOutcome(turn);
    if (continuationOutcome !== null) {
      return { ...base, outcome: continuationOutcome };
    }
    if (frozen === null) {
      return { ...base, outcome: 'NOT_ELIGIBLE' };
    }
    return {
      ...base,
      outcome: toWireDeliveryOutcome(frozen.delivery.outcome),
      contextText: frozen.content,
      contextPackIdentity: frozen.delivery.contextPackIdentity,
      runId: frozen.record.runId,
      explanationSummary: this.dependencies.agentRuntime.explanationSummary(frozen.record, frozen.delivery),
    };
  }

  private authenticateBinding(
    agentRegistrationId: string,
    connectorInstallationId: string,
    presentedSecret: string | undefined,
  ): LocalAgentBinding {
    const binding = this.dependencies.userControl.getActiveLocalAgentBinding(agentRegistrationId);
    if (
      binding === null ||
      binding.agentInstallationId !== connectorInstallationId ||
      presentedSecret === undefined ||
      sha256Hex(presentedSecret) !== binding.secretHash
    ) {
      throw new AgentBindingInvalid();
    }
    return binding;
  }

  /**
   * The Binding-credential gate of the v11 cognition content routes (F1-10).
   * Only the Binding secret is accepted: the bootstrap credential and
   * browser session headers both fail closed here.
   */
  authenticateCognitionBinding(
    agentType: SupportedAgentType,
    codexInstallationId: string,
    presentedSecret: string | undefined,
  ): { agentRegistrationId: string; preference: 'enabled' | 'disabled' } {
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentType === agentType);
    if (connection === undefined) {
      throw new LocalAgentGatewayNotSynced();
    }
    this.authenticateBinding(
      connection.agentRegistrationId,
      codexInstallationId,
      presentedSecret,
    );
    return {
      agentRegistrationId: connection.agentRegistrationId,
      preference: connection.preference,
    };
  }

  /**
   * Re-reads the canonical owners after an asynchronous Context operation.
   * Context permission is intentionally absent: revocation is prospective,
   * while Delete and Agent/session closure invalidate an in-flight commit.
   */
  private contextContinuationOutcome(
    expectedTurn: ConnectorTurnRecord,
  ): 'AGENT_DISABLED' | 'DISCARDED_DELETED_GENERATION' | 'STALE_AGENT_SESSION' | null {
    const currentConnection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentRegistrationId === expectedTurn.agentRegistrationId);
    if (currentConnection?.preference === 'disabled') {
      return 'AGENT_DISABLED';
    }
    if (currentConnection === undefined) {
      return 'STALE_AGENT_SESSION';
    }

    const currentTurn = this.dependencies.turns.find({
      agentRegistrationId: expectedTurn.agentRegistrationId,
      connectorInstallationId: expectedTurn.connectorInstallationId,
      nativeSessionId: expectedTurn.nativeSessionId,
      nativeTurnId: expectedTurn.nativeTurnId,
    });
    if (currentTurn?.state === 'DELETED') {
      return 'DISCARDED_DELETED_GENERATION';
    }
    if (
      currentTurn === null ||
      currentTurn.state !== 'OPEN' ||
      currentTurn.turnId !== expectedTurn.turnId ||
      currentTurn.agentSessionGeneration !== expectedTurn.agentSessionGeneration
    ) {
      return 'STALE_AGENT_SESSION';
    }

    const session = this.dependencies.sessions.findOpen(expectedTurn.agentRegistrationId);
    if (
      session === null ||
      session.connectorInstallationId !== expectedTurn.connectorInstallationId ||
      session.generation !== expectedTurn.agentSessionGeneration
    ) {
      return 'STALE_AGENT_SESSION';
    }
    const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
      'source',
      sourceTargetKey(conversationIdentityForTurn(currentTurn)),
    );
    return barrier !== null && barrier.generation > currentTurn.deletionGenerationObserved
      ? 'DISCARDED_DELETED_GENERATION'
      : null;
  }


  /**
   * Durable acceptance of one content event (F0-07). Everything is re-checked
   * here: binding, preference, project resolution, current data eligibility,
   * deletion barrier, idempotency and backpressure. The payload only enters
   * the inbox after all of them pass; that accepted row is the durable work.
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
    this.authenticateBinding(
      connection.agentRegistrationId,
      envelope.codexInstallationId,
      presentedSecret,
    );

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

    let session = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    const turnIdentity = {
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: envelope.codexInstallationId,
      nativeSessionId: envelope.nativeSessionId,
      nativeTurnId: envelope.nativeTurnId,
    };
    const knownTurn = this.dependencies.turns.find(turnIdentity);
    let turn =
      session === null || session.connectorInstallationId !== envelope.codexInstallationId
        ? null
        : this.dependencies.turns.findOpen(turnIdentity, session.generation);
    if (knownTurn?.state === 'DELETED') {
      return denied('DISCARDED_DELETED_GENERATION');
    }
    // A retained Source revision is an idempotency receipt, not a deletion
    // bypass. Gate before `committedEventReplay()` reads its content digest so
    // a partial delete never turns late replay into a content-equality oracle.
    if (knownTurn !== null) {
      const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
        'source',
        sourceTargetKey(conversationIdentityForTurn(knownTurn)),
      );
      if (barrier !== null && knownTurn.deletionGenerationObserved < barrier.generation) {
        return denied('DISCARDED_DELETED_GENERATION');
      }
    }
    const fragmentKey = userFragmentIdentityKey(envelope);
    if (envelope.eventKind === 'USER_PROMPT_SUBMITTED') {
      const existing = this.dependencies.inbox.findByIdentityKey(fragmentKey);
      if (existing !== null) {
        return existing.eventKind === envelope.eventKind &&
          existing.stopHookActive === envelope.stopHookActive &&
          existing.payloadSha256 === sha256Hex(envelope.payload)
          ? denied('NO_CHANGE_IDEMPOTENT', { inboxId: existing.inboxId })
          : denied('SOURCE_EVENT_CONFLICT');
      }
      // Inbox is a bounded acceptance buffer, not the long-lived idempotency
      // owner. Once its compact receipt expires, the canonical SourceRevision
      // still answers the same user-fragment identity without re-admission.
      const sourceReplay = this.dependencies.sourceEvidence.committedEventReplay(
        fragmentKey,
        envelope.eventKind,
        envelope.stopHookActive,
        envelope.payload,
      );
      if (sourceReplay.outcome !== 'absent') {
        return sourceReplay.outcome === 'match'
          ? denied('NO_CHANGE_IDEMPOTENT')
          : denied('SOURCE_EVENT_CONFLICT');
      }
    } else {
      const replay = this.dependencies.inbox.findStopByBridgeRequest(
        connection.agentRegistrationId,
        envelope.codexInstallationId,
        envelope.nativeSessionId,
        envelope.nativeTurnId,
        envelope.bridgeRequestId,
      );
      if (replay !== null) {
        if (
          replay.stopHookActive !== envelope.stopHookActive ||
          replay.payloadSha256 !== sha256Hex(envelope.payload)
        ) {
          return denied('SOURCE_EVENT_CONFLICT');
        }
        return denied('NO_CHANGE_IDEMPOTENT', {
          inboxId: replay.inboxId,
          stopCycle: replay.stopCycle,
        });
      }
      const sourceReplay = this.dependencies.sourceEvidence.committedEventReplay(
        stopObservationIdentityKey(envelope),
        envelope.eventKind,
        envelope.stopHookActive,
        envelope.payload,
      );
      if (sourceReplay.outcome !== 'absent') {
        return sourceReplay.outcome === 'match'
          ? denied('NO_CHANGE_IDEMPOTENT', { stopCycle: sourceReplay.stopCycle })
          : denied('SOURCE_EVENT_CONFLICT');
      }
    }
    if (envelope.eventKind === 'ASSISTANT_STOP_OBSERVED' && turn === null) {
      return denied('STALE_AGENT_SESSION');
    }
    const resolution =
      turn === null
        ? this.dependencies.userControl.resolveAgentProject({
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: envelope.codexInstallationId,
            nativeSessionId: envelope.nativeSessionId,
            cwd: envelope.projectHint?.cwd,
          })
        : {
            outcome: turn.projectResolution,
            projectId: turn.projectId,
          };
    if (resolution.outcome === 'AMBIGUOUS') {
      return denied('PROJECT_AMBIGUOUS');
    }
    if (resolution.outcome === 'UNBOUND') {
      return denied('PROJECT_UNBOUND');
    }

    const capture = this.dependencies.dataLifecycle.checkEligibility({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      scope: {
        userId: this.dependencies.userControl.getState().userId,
        agentRegistrationId: connection.agentRegistrationId,
        projectId: resolution.projectId,
        sourceId: null,
        operationId: null,
        processingLocation: null,
        providerId: null,
        profileGeneration: null,
      },
    });
    const captureGranted = capture.eligible;
    const barrier =
      turn === null
        ? null
        : this.dependencies.dataLifecycle.deletionBarrierFor(
            'source',
            sourceTargetKey(conversationIdentityForTurn(turn)),
          );
    if (envelope.eventKind === 'USER_PROMPT_SUBMITTED') {
      if (!captureGranted) {
        return denied('DATA_USE_DENIED');
      }
    } else {
      // A retained Inbox receipt answers only an exact replay above. The
      // ConnectorTurn remains the authority for every new Stop observation's
      // prospective revocation and deletion eligibility.
      if (turn === null || turn.capturePermissionGeneration === null) {
        return denied('STALE_AGENT_SESSION');
      }
      if (barrier !== null && turn.deletionGenerationObserved < barrier.generation) {
        return denied('DISCARDED_DELETED_GENERATION');
      }
    }

    const volume = this.dependencies.inbox.pendingVolume();
    if (
      volume.rows >= this.dependencies.limits.inboxMaxPendingEvents ||
      volume.payloadBytes + Buffer.byteLength(envelope.payload, 'utf8') >
        this.dependencies.limits.inboxMaxPendingPayloadBytes
    ) {
      return denied('CAPTURE_BACKPRESSURE');
    }

    // New content is hashed only after the authoritative Project,
    // permission, deletion and capacity checks pass. Receipt replay is the
    // sole earlier digest use because it compares against an already accepted
    // event rather than admitting a new behavior.
    const payloadSha256 = sha256Hex(envelope.payload);

    if (session === null || session.connectorInstallationId !== envelope.codexInstallationId) {
      session = this.ensureOpenSession(
        connection.agentRegistrationId,
        envelope.codexInstallationId,
        envelope.nativeSessionId,
      );
    }
    if (turn === null || envelope.eventKind === 'USER_PROMPT_SUBMITTED') {
      try {
        turn = this.dependencies.turns.begin({
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: envelope.codexInstallationId,
          nativeSessionId: envelope.nativeSessionId,
          nativeTurnId: envelope.nativeTurnId,
          agentSessionGeneration: session.generation,
          projectId: resolution.projectId,
          projectResolution: resolution.outcome,
          capturePermissionGeneration: capture.generation,
          contextPermissionGeneration: null,
          deletionGenerationObserved: turn?.deletionGenerationObserved ?? 0,
        });
        this.purgeClosedTurnRuntimeState();
      } catch (error) {
        if (error instanceof ConnectorTurnStale) {
          return denied('STALE_AGENT_SESSION');
        }
        throw error;
      }
    }
    const acceptance = this.dependencies.database.transaction(() => {
      // ConnectorTurn owns the acceptance-time sequence. Reserving and
      // inserting the Inbox row are one commit, so a failed insert cannot
      // consume a cycle and expired Inbox receipts cannot permit reuse.
      const stopCycle =
        envelope.eventKind === 'ASSISTANT_STOP_OBSERVED'
          ? this.dependencies.turns.reserveNextStopCycle(turn.turnId)
          : null;
      const accepted = this.dependencies.inbox.insertAccepted({
        identityKey:
          envelope.eventKind === 'USER_PROMPT_SUBMITTED'
            ? fragmentKey
            : stopObservationIdentityKey(envelope),
        turnId: turn.turnId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: envelope.codexInstallationId,
        agentSessionGeneration: session.generation,
        projectId: turn.projectId,
        projectResolution: turn.projectResolution,
        eventKind: envelope.eventKind,
        nativeSessionId: envelope.nativeSessionId,
        nativeTurnId: envelope.nativeTurnId,
        stopCycle,
        stopHookActive: envelope.stopHookActive,
        bridgeRequestId: envelope.bridgeRequestId,
        payloadSha256,
        payload: envelope.payload,
        permissionGeneration:
          envelope.eventKind === 'USER_PROMPT_SUBMITTED'
            ? capture.generation
            : (turn.capturePermissionGeneration ?? 0),
        deletionGenerationObserved: turn.deletionGenerationObserved,
        occurredAtMs: envelope.occurredAtMs,
        capturedAtMs: envelope.capturedAtMs,
      });
      return { accepted, stopCycle };
    });

    return {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome: 'ACCEPTED',
      inboxId: acceptance.accepted.inboxId,
      stopCycle: acceptance.stopCycle,
    };
  }

  /**
   * Drains one accepted inbox row through the source-ingestion application
   * path into SourceEvidence. The row is claimed first; on a drain error the
   * claim is released so the caller's error leaves the row claimable again.
   * The deletion barrier is re-checked inside the same transaction: content
   * accepted before a deletion can drain, content from a deleted generation
   * never comes back.
   */
  drainInboxEvent(
    inboxId: string,
  ):
    | 'committed'
    | 'discarded'
    | 'not-found'
    | 'already-terminal'
    | 'failed-corrupt'
    | 'deferred-order' {
    const row = this.dependencies.inbox.get(inboxId);
    if (row === null) {
      return 'not-found';
    }
    if (row.status !== 'accepted' && row.status !== 'retry_wait') {
      return 'already-terminal';
    }
    if (
      row.turnId !== null &&
      this.dependencies.inbox.hasEarlierPending(row.turnId, row.acceptanceSeq)
    ) {
      // The public drain seam obeys the same canonical turn ordering as the
      // durable runner; callers cannot create an assistant-only aggregate by
      // manually overtaking the user fragment.
      return 'deferred-order';
    }
    const claim = this.dependencies.inbox.claimSpecific(
      inboxId,
      this.dependencies.claimLeaseMs,
    );
    if (claim === null) {
      return 'already-terminal';
    }
    try {
      return this.drainClaimedRow(inboxId, claim.claimToken);
    } catch (error) {
      this.dependencies.inbox.releaseClaim(inboxId, claim.claimToken, row.status);
      throw error;
    }
  }

  /**
   * The CAPTURE owner-work path: the caller already holds the durable claim
   * and reports drain errors through its own failClaim, so a throw leaves
   * the claim exactly as it was.
   */
  drainClaimedInboxEvent(input: {
    inboxId: string;
    claimToken: string;
  }): 'committed' | 'discarded' | 'failed-corrupt' {
    return this.drainClaimedRow(input.inboxId, input.claimToken);
  }

  private drainClaimedRow(
    inboxId: string,
    claimToken: string,
  ): 'committed' | 'discarded' | 'failed-corrupt' {
    const row = this.dependencies.inbox.get(inboxId);
    if (row === null || row.status !== 'running' || row.claimToken !== claimToken) {
      throw new ConnectorInboxStateCorrupt();
    }
    return this.dependencies.database.transaction(() => {
      if (row.payload === null || row.turnId === null) {
        // An unfinished row without payload is corrupt; fail terminally.
        this.dependencies.inbox.failClaimTerminal(
          inboxId,
          claimToken,
          'CONNECTOR_INBOX_STATE_CORRUPT',
        );
        return 'failed-corrupt' as const;
      }
      const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
        'source',
        sourceTargetKey({
          turnId: row.turnId,
          agentRegistrationId: row.agentRegistrationId,
          connectorInstallationId: row.connectorInstallationId,
          nativeSessionId: row.nativeSessionId,
          nativeTurnId: row.nativeTurnId,
          projectId: row.projectId,
        }),
      );
      if (barrier !== null && barrier.generation > row.deletionGenerationObserved) {
        this.dependencies.inbox.completeClaimDiscarded(
          inboxId,
          claimToken,
          'DELETED_GENERATION',
        );
        return 'discarded' as const;
      }
      const result = this.dependencies.sourceIngestion.captureAcceptedConversationEvent({
        turnId: row.turnId,
        agentRegistrationId: row.agentRegistrationId,
        connectorInstallationId: row.connectorInstallationId,
        nativeSessionId: row.nativeSessionId,
        projectId: row.projectId,
        eventIdentityKey: row.identityKey,
        acceptanceSeq: row.acceptanceSeq,
        agentSessionGeneration: row.agentSessionGeneration,
        nativeTurnId: row.nativeTurnId,
        eventKind: row.eventKind,
        payload: row.payload,
        payloadSha256: row.payloadSha256,
        stopCycle: row.stopCycle,
        stopHookActive: row.stopHookActive,
        permissionGeneration: row.permissionGeneration,
        deletionGenerationObserved: row.deletionGenerationObserved,
        occurredAtMs: row.occurredAtMs,
        capturedAtMs: row.capturedAtMs,
        receivedAtMs: row.receivedAtMs,
      });
      if (result.outcome === 'COMMITTED') {
        // F1-06: the automatic-coverage wake and the Hook explicit-intent
        // submit share this capture transaction (the owner-work handoff).
        this.dependencies.conversationCommitHook?.({
          eventKind: row.eventKind,
          agentRegistrationId: row.agentRegistrationId,
          connectorInstallationId: row.connectorInstallationId,
          nativeSessionId: row.nativeSessionId,
          projectId: row.projectId,
          eventIdentityKey: row.identityKey,
          promptText: row.eventKind === 'USER_PROMPT_SUBMITTED' ? row.payload : null,
        });
      }
      this.dependencies.inbox.completeClaimCommitted(
        inboxId,
        claimToken,
        result.sourceRevisionId,
        result.sourceGeneration,
      );
      return 'committed' as const;
    });
  }

  /**
   * User-confirmed rebind: revoke the current binding, delete its secret and
   * close open generations. The next handshake establishes a fresh binding.
   */
  async rebindAgent(agentRegistrationId: string, onCommit?: () => void): Promise<void> {
    await this.serialized('codex', async () => {
      const binding = this.dependencies.userControl.getActiveLocalAgentBinding(agentRegistrationId);
      let existingSecret: string | null = null;
      if (binding !== null) {
        existingSecret = await this.dependencies.credentials.read(
          AGENT_BINDING_CREDENTIAL_SERVICE,
          binding.keychainAccount,
        );
        // Delete the external credential first while the authoritative binding
        // still identifies it. A deletion failure leaves the active binding
        // intact, so the same responsibility path can be retried.
        try {
          await this.dependencies.credentials.delete(
            AGENT_BINDING_CREDENTIAL_SERVICE,
            binding.keychainAccount,
          );
        } catch (error) {
          if (existingSecret !== null) {
            try {
              const afterFailure = await this.dependencies.credentials.read(
                AGENT_BINDING_CREDENTIAL_SERVICE,
                binding.keychainAccount,
              );
              if (afterFailure === null) {
                await this.dependencies.credentials.create(
                  AGENT_BINDING_CREDENTIAL_SERVICE,
                  binding.keychainAccount,
                  existingSecret,
                );
              } else if (afterFailure !== existingSecret) {
                throw new Error('binding credential changed during failed deletion');
              }
            } catch (compensationError) {
              throw new AggregateError(
                [error, compensationError],
                'credential deletion failed and the active binding credential could not be preserved',
              );
            }
          }
          throw error;
        }
      }
      try {
        this.dependencies.database.transaction(() => {
          if (binding !== null) {
            this.dependencies.userControl.revokeLocalAgentBinding(binding.bindingId);
          }
          this.dependencies.sessions.closeOpen(agentRegistrationId);
          this.dependencies.turns.closeOpenForRegistration(agentRegistrationId);
          this.purgeClosedTurnRuntimeState();
          onCommit?.();
        });
      } catch (error) {
        if (binding !== null && existingSecret !== null) {
          try {
            await this.dependencies.credentials.create(
              AGENT_BINDING_CREDENTIAL_SERVICE,
              binding.keychainAccount,
              existingSecret,
            );
          } catch (compensationError) {
            throw new AggregateError(
              [error, compensationError],
              'binding revocation failed and its credential could not be restored',
            );
          }
        }
        throw error;
      }
    });
  }

  /** Closing the switch terminates open generations; the binding is kept. */
  handlePreferenceDisabled(agentRegistrationId: string): void {
    this.dependencies.sessions.closeOpen(agentRegistrationId);
    this.dependencies.turns.closeOpenForRegistration(agentRegistrationId);
    this.purgeClosedTurnRuntimeState();
  }

  private purgeClosedTurnRuntimeState(): void {
    this.dependencies.agentRuntime.purgeClosedTurns();
  }

  private ensureOpenSession(
    agentRegistrationId: string,
    connectorInstallationId: string,
    nativeSessionId: string,
  ): AgentSessionRecord {
    const current = this.dependencies.sessions.findOpen(agentRegistrationId);
    if (current !== null) {
      if (current.connectorInstallationId !== connectorInstallationId) {
        throw new AgentBindingInvalid();
      }
      return this.dependencies.sessions.observeNativeSession(
        agentRegistrationId,
        nativeSessionId,
      );
    }
    return this.dependencies.sessions.openNext(
      agentRegistrationId,
      connectorInstallationId,
      randomUUID(),
      nativeSessionId,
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
        ideExtensionError: error,
        codexInstallationId: null,
        codexInstallationIdError: `no installation probe registered for ${descriptor.agentType}`,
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
        ideExtensionError: message,
        codexInstallationId: null,
        codexInstallationIdError: error instanceof Error ? error.message : String(error),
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
