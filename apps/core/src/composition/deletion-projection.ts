import { SqliteAgentRuntimeRepository } from '../adapters/sqlite/agent-runtime-repository.js';
import { SqliteConnectorInboxRepository } from '../adapters/sqlite/connector-inbox-repository.js';
import { SqliteConnectorTurnRepository } from '../adapters/sqlite/connector-turn-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { ConnectorCaptureLifecycle } from '../gateway/local-agent-gateway/connector-capture-lifecycle.js';
import { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import { EmptyContextPort } from '../modules/agent-runtime/agent-runtime-contract.js';
import { ConnectorTurns } from '../modules/connector-turn/connector-turn.js';
import {
  DataLifecycle,
  type DeletionRetryPolicy,
} from '../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';

export function attachDeletionOwners(input: {
  dataLifecycle: DataLifecycle;
  connectorInbox: SqliteConnectorInboxRepository;
  connectorTurns: ConnectorTurns;
  agentRuntime: AgentRuntime;
  sourceEvidence: SourceEvidence;
  retryPolicy: DeletionRetryPolicy;
}): ConnectorCaptureLifecycle {
  const connectorCapture = new ConnectorCaptureLifecycle(
    input.connectorInbox,
    input.connectorTurns,
  );
  input.dataLifecycle.attachLifecycle(
    [connectorCapture, input.agentRuntime, input.sourceEvidence],
    input.sourceEvidence,
    input.retryPolicy,
  );
  return connectorCapture;
}

/** Rebuilds only the real owner graph needed to project Tombstones on staging. */
export function replayDeletionBarriersThroughOwners(
  database: SqliteDatabase,
  contextBuildTimeoutMs: number,
  retryPolicy: DeletionRetryPolicy,
): void {
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database));
  const sourceEvidence = new SourceEvidence(
    new SqliteSourceEvidenceRepository(database),
    dataLifecycle,
  );
  attachDeletionOwners({
    dataLifecycle,
    connectorInbox: new SqliteConnectorInboxRepository(database),
    connectorTurns: new ConnectorTurns(new SqliteConnectorTurnRepository(database)),
    agentRuntime: new AgentRuntime(
      new SqliteAgentRuntimeRepository(database),
      new EmptyContextPort(),
      contextBuildTimeoutMs,
    ),
    sourceEvidence,
    retryPolicy,
  });
  dataLifecycle.replayDeletionBarriers();
}
