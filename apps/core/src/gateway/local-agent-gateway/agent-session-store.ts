import { config } from '../../config.js';

export interface AgentSessionRecord {
  readonly agentSessionId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly generation: number;
  readonly activeNativeSessionIds: readonly string[];
  readonly closed: boolean;
}

interface MutableSession {
  agentSessionId: string;
  agentRegistrationId: string;
  connectorInstallationId: string;
  generation: number;
  nativeSessionsLastSeen: Map<string, number>;
}

/** Process-epoch session observation; it owns no durable business state. */
export class InMemoryAgentSessionStore {
  private readonly open = new Map<string, MutableSession>();
  private readonly lastGeneration = new Map<string, number>();

  constructor(
    private readonly maxTrackedNativeSessions = config.agentNativeSessionMaxTracked.value,
  ) {}

  closeAllOpen(): void {
    this.open.clear();
  }

  closeOpen(agentRegistrationId: string): void {
    this.open.delete(agentRegistrationId);
  }

  findOpen(agentRegistrationId: string): AgentSessionRecord | null {
    const session = this.open.get(agentRegistrationId);
    return session === undefined ? null : this.view(session);
  }

  openNext(
    agentRegistrationId: string,
    connectorInstallationId: string,
    agentSessionId: string,
    nativeSessionId: string,
  ): AgentSessionRecord {
    const generation = (this.lastGeneration.get(agentRegistrationId) ?? 0) + 1;
    this.lastGeneration.set(agentRegistrationId, generation);
    const session: MutableSession = {
      agentSessionId,
      agentRegistrationId,
      connectorInstallationId,
      generation,
      nativeSessionsLastSeen: new Map([[nativeSessionId, Date.now()]]),
    };
    this.open.set(agentRegistrationId, session);
    return this.view(session);
  }

  observeNativeSession(agentRegistrationId: string, nativeSessionId: string): AgentSessionRecord {
    const session = this.open.get(agentRegistrationId);
    if (session === undefined) throw new Error('AGENT_SESSION_STATE_CORRUPT');
    session.nativeSessionsLastSeen.set(nativeSessionId, Date.now());
    const bounded = [...session.nativeSessionsLastSeen.entries()]
      .sort(([leftId, leftSeen], [rightId, rightSeen]) =>
        rightSeen - leftSeen || leftId.localeCompare(rightId))
      .slice(0, this.maxTrackedNativeSessions);
    session.nativeSessionsLastSeen = new Map(bounded);
    return this.view(session);
  }

  endNativeSession(agentRegistrationId: string, nativeSessionId: string): boolean {
    const session = this.open.get(agentRegistrationId);
    return session?.nativeSessionsLastSeen.delete(nativeSessionId) ?? false;
  }

  private view(session: MutableSession): AgentSessionRecord {
    return {
      agentSessionId: session.agentSessionId,
      agentRegistrationId: session.agentRegistrationId,
      connectorInstallationId: session.connectorInstallationId,
      generation: session.generation,
      activeNativeSessionIds: [...session.nativeSessionsLastSeen.keys()].sort(),
      closed: false,
    };
  }
}
