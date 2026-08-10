import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  CONNECTOR_CONTRACT_VERSION,
  type BootstrapHandshakeRequest,
  type BootstrapHandshakeResponse,
  type ExchangeHandshakeRequest,
  type ExchangeHandshakeResponse,
  type SessionEndedRequest,
  type SessionEndedResponse,
} from '@sapilume/contracts/connector-contract';
import type { LocalAgentBinding, SupportedAgentType } from '../../modules/user-control/user-control-contract.js';
import type { ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import type { AgentSessionRecord } from '../../adapters/sqlite/agent-session-repository.js';
import type { AgentSessionStore } from './gateway-ports.js';
import { AgentBindingInvalid, LocalAgentGatewayNotSynced } from './local-agent-gateway-contract.js';
import type { AgentCatalogService } from './agent-catalog-service.js';

function sha256Hex(secret: string): string {
  return `sha256:${createHash('sha256').update(secret, 'utf8').digest('hex')}`;
}

export class AgentBindingSessionService {
  constructor(
    private readonly dependencies: {
      readonly userControl: UserControl;
      readonly sessions: AgentSessionStore;
      readonly credentials: SecureCredentialStore;
      readonly bindingCredentialAccount: (agentType: SupportedAgentType) => string;
      readonly turns: ConnectorTurns;
      readonly database: SqliteDatabase;
      readonly catalog: Pick<AgentCatalogService, 'pluginDefinitionDigest'>;
      readonly purgeClosedTurnRuntimeState: () => void;
    },
  ) {}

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

  /** Core restart bumps the epoch: all open generations close. */
  beginCoreEpoch(): void {
    this.dependencies.sessions.closeAllOpen();
    this.dependencies.turns.closeAllOpen();
    this.purgeClosedTurnRuntimeState();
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
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(request.agentType);
    if (connection === null) {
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
        this.dependencies.catalog.pluginDefinitionDigest(request.agentType);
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
      const currentPreference = this.dependencies.userControl.getPrimaryAgentConnection(
        request.agentType,
      )?.preference;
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
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(request.agentType);
    if (connection === null) {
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
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(request.agentType);
    if (connection === null) {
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
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(request.agentType);
    if (connection === null || connection.preference === 'disabled') return false;
    const binding = this.dependencies.userControl.getActiveLocalAgentBinding(
      connection.agentRegistrationId,
    );
    if (binding?.agentInstallationId !== request.codexInstallationId) return false;
    const session = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    return session?.activeNativeSessionIds.includes(request.nativeSessionId) ?? false;
  }
  authenticateBinding(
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
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(agentType);
    if (connection === null) {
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
    this.dependencies.purgeClosedTurnRuntimeState();
  }

  ensureOpenSession(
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
}

export class AgentConnectionDisabled extends Error {
  readonly code = 'AGENT_DISABLED';

  constructor() {
    super('The AgentConnectionPreference is disabled');
    this.name = 'AgentConnectionDisabled';
  }
}
