import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  AGENT_CONNECTOR_CONTRACT_VERSION,
  type AgentConnectorBootstrapRequest,
  type AgentConnectorBootstrapResponse,
  type AgentConnectorIdentity,
  type AgentConnectorSessionEndedRequest,
  type AgentConnectorSessionEndedResponse,
  agentConnectorCapabilityFingerprint,
} from '@sapilume/contracts/agent-connector-contract';
import type { AgentSessionRecord } from '../../gateway/local-agent-gateway/agent-session-store.js';
import type { AgentSessionStore } from '../../gateway/local-agent-gateway/gateway-ports.js';
import { AgentBindingInvalid, LocalAgentGatewayNotSynced } from '../../gateway/local-agent-gateway/local-agent-gateway-contract.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentTypeId, LocalAgentBinding } from '../../modules/user-control/user-control-contract.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import type { SqliteDatabase } from '../sqlite/database.js';

function sha256Hex(secret: string): string {
  return `sha256:${createHash('sha256').update(secret, 'utf8').digest('hex')}`;
}

/**
 * Shared binding/session owner for every fully implemented Agent adapter.
 * It owns no new durable state: UserControl owns bindings and Gateway owns
 * process-epoch sessions.
 */
export class AgentConnectorBinding {
  private bindingSection: Promise<unknown> | null = null;

  constructor(
    private readonly dependencies: {
      readonly agentType: AgentTypeId;
      readonly surfaceId: string;
      readonly userControl: UserControl;
      readonly sessions: AgentSessionStore;
      readonly credentials: SecureCredentialStore;
      readonly bindingCredentialAccount: () => string;
      readonly observeHistorySession: (input: {
        readonly agentRegistrationId: string;
        readonly connectorInstallationId: string;
        readonly nativeSessionId: string;
      }) => void;
      readonly database: SqliteDatabase;
      /** Adapter-owned, content-free integration digest (for example Hook config). */
      readonly observedIntegrationDigest: () => string | null;
      /** Native-plugin adapters bind the wire identity to their latest observation. */
      readonly expectedInstallationId?: (() => string | null) | undefined;
      readonly purgeClosedTurnRuntimeState: (agentRegistrationId?: string) => void;
    },
  ) {}

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const prior = this.bindingSection ?? Promise.resolve();
    const result = prior.then(operation, operation);
    const stored: Promise<unknown> = result.catch(() => undefined);
    this.bindingSection = stored;
    void stored.then(() => {
      if (this.bindingSection === stored) this.bindingSection = null;
    });
    return result;
  }

  assertIdentity(identity: AgentConnectorIdentity): void {
    if (
      identity.agentType !== this.dependencies.agentType ||
      identity.surfaceId !== this.dependencies.surfaceId ||
      identity.capabilityFingerprint !==
        agentConnectorCapabilityFingerprint({
          agentType: this.dependencies.agentType,
          surfaceId: this.dependencies.surfaceId,
        })
    ) {
      throw new AgentBindingInvalid();
    }
  }

  async bootstrap(request: AgentConnectorBootstrapRequest): Promise<AgentConnectorBootstrapResponse> {
    this.assertIdentity(request);
    const connection = this.currentConnection();
    const base = {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      preference: connection.preference,
    } as const;
    if (!this.matchesExpectedInstallation(request.connectorInstallationId)) {
      return {
        ...base,
        outcome: 'REBIND_REQUIRED',
        reasonCode: 'BINDING_CONFLICT',
        bindingKeychainAccount: null,
        sessionGeneration: null,
      };
    }
    if (connection.preference === 'disabled') {
      return {
        ...base,
        outcome: 'AGENT_DISABLED',
        reasonCode: 'AGENT_DISABLED',
        bindingKeychainAccount: null,
        sessionGeneration: null,
      };
    }
    return this.serialized(async () => {
      let binding = this.dependencies.userControl.getActiveLocalAgentBinding(connection.agentRegistrationId);
      const observedIntegrationDigest = this.dependencies.observedIntegrationDigest();
      let createdCredential: { account: string; secretHash: string } | null = null;
      let reasonCode: 'BINDING_AUTO_REPAIRED' | null = null;
      if (binding !== null && binding.agentInstallationId !== request.connectorInstallationId) {
        return {
          ...base,
          outcome: 'REBIND_REQUIRED' as const,
          reasonCode: 'BINDING_CONFLICT' as const,
          bindingKeychainAccount: null,
          sessionGeneration: null,
        };
      }
      if (binding === null) {
        const keychainAccount = this.dependencies.bindingCredentialAccount();
        const secret = randomBytes(32).toString('base64url');
        await this.dependencies.credentials.delete(AGENT_BINDING_CREDENTIAL_SERVICE, keychainAccount);
        await this.dependencies.credentials.create(AGENT_BINDING_CREDENTIAL_SERVICE, keychainAccount, secret);
        createdCredential = { account: keychainAccount, secretHash: sha256Hex(secret) };
      } else {
        const secret = await this.dependencies.credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, binding.keychainAccount);
        if (secret === null || sha256Hex(secret) !== binding.secretHash) {
          const regenerated = randomBytes(32).toString('base64url');
          await this.dependencies.credentials.delete(AGENT_BINDING_CREDENTIAL_SERVICE, binding.keychainAccount);
          await this.dependencies.credentials.create(AGENT_BINDING_CREDENTIAL_SERVICE, binding.keychainAccount, regenerated);
          createdCredential = { account: binding.keychainAccount, secretHash: sha256Hex(regenerated) };
          reasonCode = 'BINDING_AUTO_REPAIRED';
        }
      }
      const currentConnection = this.dependencies.userControl.getPrimaryAgentConnection(this.dependencies.agentType);
      const currentPreference = currentConnection?.preference;
      const observationChanged =
        currentConnection?.agentRegistrationId !== connection.agentRegistrationId ||
        !this.matchesExpectedInstallation(request.connectorInstallationId) ||
        this.dependencies.observedIntegrationDigest() !== observedIntegrationDigest;
      if ((currentPreference !== 'enabled' || observationChanged) && createdCredential !== null) {
        await this.dependencies.credentials.delete(AGENT_BINDING_CREDENTIAL_SERVICE, createdCredential.account);
      }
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
      if (observationChanged) {
        return {
          ...base,
          outcome: 'REBIND_REQUIRED' as const,
          reasonCode: 'BINDING_CONFLICT' as const,
          bindingKeychainAccount: null,
          sessionGeneration: null,
        };
      }
      if (createdCredential !== null) {
        try {
          if (binding === null) {
            binding = this.dependencies.userControl.createLocalAgentBinding({
              agentRegistrationId: connection.agentRegistrationId,
              agentInstallationId: request.connectorInstallationId,
              keychainAccount: createdCredential.account,
              secretHash: createdCredential.secretHash,
              observedPluginDefinitionDigest: observedIntegrationDigest,
            });
          } else {
            this.dependencies.userControl.replaceLocalAgentBindingCredential(binding.bindingId, createdCredential.account, createdCredential.secretHash);
          }
        } catch (error) {
          try {
            await this.dependencies.credentials.delete(AGENT_BINDING_CREDENTIAL_SERVICE, createdCredential.account);
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'binding persistence failed and its new credential could not be removed');
          }
          throw error;
        }
      }
      if (binding === null) throw new AgentBindingInvalid();
      if (observedIntegrationDigest !== null && binding.observedPluginDefinitionDigest !== observedIntegrationDigest) {
        binding = this.dependencies.userControl.observeLocalAgentBindingPluginDefinition(binding.bindingId, observedIntegrationDigest);
      }
      const session = this.ensureOpenSession(connection.agentRegistrationId, request.connectorInstallationId, request.nativeSessionId);
      return {
        ...base,
        outcome: 'CONNECTED' as const,
        reasonCode,
        bindingKeychainAccount: binding.keychainAccount,
        sessionGeneration: session.generation,
      };
    });
  }

  sessionEnded(request: AgentConnectorSessionEndedRequest): AgentConnectorSessionEndedResponse {
    this.assertIdentity(request);
    if (!this.matchesExpectedInstallation(request.connectorInstallationId)) {
      return { contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'REBIND_REQUIRED' };
    }
    const connection = this.currentConnection();
    if (connection.preference === 'disabled') {
      return { contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'AGENT_DISABLED' };
    }
    const binding = this.dependencies.userControl.getActiveLocalAgentBinding(connection.agentRegistrationId);
    if (binding === null || binding.agentInstallationId !== request.connectorInstallationId) {
      return { contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'REBIND_REQUIRED' };
    }
    if (!this.dependencies.sessions.endNativeSession(connection.agentRegistrationId, request.nativeSessionId)) {
      return { contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'NO_OPEN_TURN' };
    }
    this.dependencies.purgeClosedTurnRuntimeState(connection.agentRegistrationId);
    return { contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'ENDED' };
  }

  isNativeSessionActive(identity: AgentConnectorIdentity & { nativeSessionId: string }): boolean {
    try {
      this.assertIdentity(identity);
    } catch (error) {
      if (error instanceof AgentBindingInvalid) return false;
      throw error;
    }
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(this.dependencies.agentType);
    if (connection === null || connection.preference === 'disabled') return false;
    if (!this.matchesExpectedInstallation(identity.connectorInstallationId)) return false;
    const binding = this.dependencies.userControl.getActiveLocalAgentBinding(connection.agentRegistrationId);
    if (binding?.agentInstallationId !== identity.connectorInstallationId) return false;
    return this.dependencies.sessions.findOpen(connection.agentRegistrationId)?.activeNativeSessionIds.includes(identity.nativeSessionId) ?? false;
  }

  authenticateBinding(agentRegistrationId: string, connectorInstallationId: string, presentedSecret: string | undefined): LocalAgentBinding {
    const binding = this.dependencies.userControl.getActiveLocalAgentBinding(agentRegistrationId);
    if (
      !this.matchesExpectedInstallation(connectorInstallationId) ||
      binding === null ||
      binding.agentInstallationId !== connectorInstallationId ||
      presentedSecret === undefined ||
      sha256Hex(presentedSecret) !== binding.secretHash
    ) {
      throw new AgentBindingInvalid();
    }
    return binding;
  }

  authenticateCurrentBinding(
    identity: AgentConnectorIdentity,
    presentedSecret: string | undefined,
  ): { agentRegistrationId: string; preference: 'enabled' | 'disabled' } {
    this.assertIdentity(identity);
    const connection = this.currentConnection();
    this.authenticateBinding(connection.agentRegistrationId, identity.connectorInstallationId, presentedSecret);
    return {
      agentRegistrationId: connection.agentRegistrationId,
      preference: connection.preference,
    };
  }

  async rebindAgent(agentRegistrationId: string, onCommit?: () => void): Promise<void> {
    const connection = this.dependencies.userControl.getAgentConnection(agentRegistrationId);
    if (connection === null || connection.agentType !== this.dependencies.agentType) {
      throw new AgentBindingInvalid();
    }
    await this.serialized(async () => {
      const binding = this.dependencies.userControl.getActiveLocalAgentBinding(agentRegistrationId);
      let existingSecret: string | null = null;
      if (binding !== null) {
        existingSecret = await this.dependencies.credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, binding.keychainAccount);
        try {
          await this.dependencies.credentials.delete(AGENT_BINDING_CREDENTIAL_SERVICE, binding.keychainAccount);
        } catch (error) {
          if (existingSecret !== null) {
            try {
              const afterFailure = await this.dependencies.credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, binding.keychainAccount);
              if (afterFailure === null) {
                await this.dependencies.credentials.create(AGENT_BINDING_CREDENTIAL_SERVICE, binding.keychainAccount, existingSecret);
              } else if (afterFailure !== existingSecret) {
                throw new Error('binding credential changed during failed deletion');
              }
            } catch (compensationError) {
              throw new AggregateError([error, compensationError], 'binding credential deletion failed and the active credential could not be preserved');
            }
          }
          throw error;
        }
      }
      try {
        this.dependencies.database.transaction(() => {
          if (binding !== null) this.dependencies.userControl.revokeLocalAgentBinding(binding.bindingId);
          onCommit?.();
        });
      } catch (error) {
        if (binding !== null && existingSecret !== null) {
          try {
            await this.dependencies.credentials.create(AGENT_BINDING_CREDENTIAL_SERVICE, binding.keychainAccount, existingSecret);
          } catch (compensationError) {
            throw new AggregateError([error, compensationError], 'binding revocation failed and its credential could not be restored');
          }
        }
        throw error;
      }
    });
  }

  ensureOpenSession(agentRegistrationId: string, connectorInstallationId: string, nativeSessionId: string): AgentSessionRecord {
    const current = this.dependencies.sessions.findOpen(agentRegistrationId);
    if (current !== null) {
      if (current.connectorInstallationId !== connectorInstallationId) throw new AgentBindingInvalid();
      this.dependencies.observeHistorySession({
        agentRegistrationId,
        connectorInstallationId,
        nativeSessionId,
      });
      return this.dependencies.sessions.observeNativeSession(agentRegistrationId, nativeSessionId);
    }
    this.dependencies.observeHistorySession({
      agentRegistrationId,
      connectorInstallationId,
      nativeSessionId,
    });
    return this.dependencies.sessions.openNext(agentRegistrationId, connectorInstallationId, randomUUID(), nativeSessionId);
  }

  private currentConnection() {
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(this.dependencies.agentType);
    if (connection === null) throw new LocalAgentGatewayNotSynced();
    return connection;
  }

  private matchesExpectedInstallation(connectorInstallationId: string): boolean {
    const expected = this.dependencies.expectedInstallationId;
    return expected === undefined || expected() === connectorInstallationId;
  }
}

export class AgentConnectorDisabled extends Error {
  readonly code = 'AGENT_DISABLED';
  constructor() {
    super('The AgentConnectionPreference is disabled');
    this.name = 'AgentConnectorDisabled';
  }
}
