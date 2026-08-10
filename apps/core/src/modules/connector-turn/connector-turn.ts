import { randomUUID } from 'node:crypto';
import type {
  ConnectorTurnIdentity,
  ConnectorTurnRecord,
  ConversationIdentity,
} from './connector-turn-contract.js';

export class ConnectorTurnStateCorrupt extends Error {
  readonly code = 'CONNECTOR_TURN_STATE_CORRUPT';

  constructor() {
    super('The authoritative ConnectorTurn state is missing or invalid');
    this.name = 'ConnectorTurnStateCorrupt';
  }
}

export class ConnectorTurnStale extends Error {
  readonly code = 'STALE_AGENT_SESSION';

  constructor() {
    super('The connector turn is no longer open in the current agent session generation');
    this.name = 'ConnectorTurnStale';
  }
}

export interface ConnectorTurnRepository {
  transact<T>(operation: () => T): T;
  find(identity: ConnectorTurnIdentity): ConnectorTurnRecord | null;
  findLatestOpenForNativeSession(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
  }): ConnectorTurnRecord | null;
  findOpenIds(turnIds: readonly string[]): readonly string[];
  insert(input: ConnectorTurnRecord): ConnectorTurnRecord;
  attachPermissionGenerations(
    turnId: string,
    capturePermissionGeneration: number | null,
    contextPermissionGeneration: number | null,
  ): ConnectorTurnRecord;
  reserveNextStopCycle(turnId: string): number;
  closeOtherOpen(identity: ConnectorTurnIdentity): void;
  closeAllOpen(): void;
  closeOpenForRegistration(agentRegistrationId: string): void;
  closeOpenForNativeSession(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
  }): void;
  markDeleted(input: ConversationIdentity & { deletionGeneration: number }): void;
}

export interface BeginConnectorTurnInput extends ConnectorTurnIdentity {
  readonly agentSessionGeneration: number;
  readonly projectId: string;
  readonly projectResolution: 'EXACT' | 'AUTHORIZED_DEFAULT';
  readonly capturePermissionGeneration: number | null;
  readonly contextPermissionGeneration: number | null;
  readonly deletionGenerationObserved: number;
}

/**
 * Canonical owner of connector turn identity and lifecycle. Downstream
 * modules receive a turn id; they never reconstruct a partial identity tuple.
 */
export class ConnectorTurns {
  constructor(private readonly repository: ConnectorTurnRepository) {}

  begin(input: BeginConnectorTurnInput): ConnectorTurnRecord {
    return this.repository.transact(() => {
      const existing = this.repository.find(input);
      if (existing !== null) {
        if (
          existing.state !== 'OPEN' ||
          existing.agentSessionGeneration !== input.agentSessionGeneration
        ) {
          throw new ConnectorTurnStale();
        }
        return this.repository.attachPermissionGenerations(
          existing.turnId,
          input.capturePermissionGeneration,
          input.contextPermissionGeneration,
        );
      }

      this.repository.closeOtherOpen(input);
      return this.repository.insert({
        turnId: randomUUID(),
        agentRegistrationId: input.agentRegistrationId,
        connectorInstallationId: input.connectorInstallationId,
        nativeSessionId: input.nativeSessionId,
        nativeTurnId: input.nativeTurnId,
        agentSessionGeneration: input.agentSessionGeneration,
        projectId: input.projectId,
        projectResolution: input.projectResolution,
        capturePermissionGeneration: input.capturePermissionGeneration,
        contextPermissionGeneration: input.contextPermissionGeneration,
        deletionGenerationObserved: input.deletionGenerationObserved,
        lastStopCycle: 0,
        state: 'OPEN',
      });
    });
  }

  findOpen(identity: ConnectorTurnIdentity, agentSessionGeneration: number): ConnectorTurnRecord | null {
    const turn = this.repository.find(identity);
    return turn?.state === 'OPEN' && turn.agentSessionGeneration === agentSessionGeneration
      ? turn
      : null;
  }

  find(identity: ConnectorTurnIdentity): ConnectorTurnRecord | null {
    return this.repository.find(identity);
  }

  /** Acceptance-time owner of monotonic Stop cycles for this canonical turn. */
  reserveNextStopCycle(turnId: string): number {
    return this.repository.reserveNextStopCycle(turnId);
  }

  findLatestOpenForNativeSession(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
  }): ConnectorTurnRecord | null {
    return this.repository.findLatestOpenForNativeSession(input);
  }

  openTurnIds(turnIds: readonly string[]): readonly string[] {
    return this.repository.findOpenIds(turnIds);
  }

  closeAllOpen(): void {
    this.repository.closeAllOpen();
  }

  closeOpenForRegistration(agentRegistrationId: string): void {
    this.repository.closeOpenForRegistration(agentRegistrationId);
  }

  closeOpenForNativeSession(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
  }): void {
    this.repository.closeOpenForNativeSession(input);
  }

  markDeleted(input: ConversationIdentity & { deletionGeneration: number }): void {
    this.repository.markDeleted(input);
  }

}
