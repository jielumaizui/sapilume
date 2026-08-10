import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { ConnectorTurns } from '../modules/connector-turn/connector-turn.js';

/**
 * Cross-owner lifecycle composition. ConnectorTurn decides which turns are
 * still open; AgentRuntime deletes only its own derived coordination rows.
 */
export class ConnectorRuntimeCleanup {
  constructor(
    private readonly turns: Pick<ConnectorTurns, 'openTurnIds'>,
    private readonly agentRuntime: Pick<
      AgentRuntime,
      'listCoordinatedTurnIds' | 'purgeUnlinkedRuns' | 'purgeTurnIds'
    >,
  ) {}

  purgeClosedTurns(): number {
    const coordinatedTurnIds = this.agentRuntime.listCoordinatedTurnIds();
    const openTurnIds = new Set(this.turns.openTurnIds(coordinatedTurnIds));
    const closedTurnIds = coordinatedTurnIds.filter((turnId) => !openTurnIds.has(turnId));
    return this.agentRuntime.purgeUnlinkedRuns() + this.agentRuntime.purgeTurnIds(closedTurnIds);
  }
}
