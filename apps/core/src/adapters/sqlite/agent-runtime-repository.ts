import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';
import {
  AgentRuntimeStateCorrupt,
  type AgentRuntimeRepository,
} from '../../modules/agent-runtime/agent-runtime.js';
import {
  ContextDeliveryResultSchema,
  RunCoordinationRecordSchema,
} from '../../modules/agent-runtime/agent-runtime-contract.js';
import type {
  CommittedContextDeliveryOutcome,
  ContextDeliveryResult,
  RunCoordinationRecord,
} from '../../modules/agent-runtime/agent-runtime-contract.js';
import type { TurnDelivery } from '../../modules/agent-runtime/agent-runtime.js';

interface RunRow {
  run_id: string;
  turn_id: string;
  agent_registration_id: string;
  connector_installation_id: string;
  agent_session_generation: number;
  native_session_id: string;
  native_turn_id: string;
  context_permission_generation: number;
  deletion_generation_observed: number;
  observability: string;
  state: string;
  run_stop_result: string | null;
}

/** SQLite adapter for AgentRuntime; it only touches ar_* tables. */
export class SqliteAgentRuntimeRepository implements AgentRuntimeRepository {
  constructor(private readonly db: SqliteDatabase) {}

  insertRunWithDelivery(
    record: Omit<RunCoordinationRecord, 'runStopResult'>,
    delivery: {
      outcome: CommittedContextDeliveryOutcome;
      contextPackIdentity: string | null;
      durationMs: number;
      content: string | null;
    },
    assertCommitAllowed: () => void,
  ): TurnDelivery {
    return this.db.transaction(() => {
      const committed = this.insertRunWithDeliveryInContextTransaction(record, delivery);
      assertCommitAllowed();
      return committed;
    });
  }

  insertRunWithDeliveryInContextTransaction(
    record: Omit<RunCoordinationRecord, 'runStopResult'>,
    delivery: {
      outcome: CommittedContextDeliveryOutcome;
      contextPackIdentity: string | null;
      durationMs: number;
      content: string | null;
    },
  ): TurnDelivery {
    const run = this.insertRun(record);
    const receipt = this.insertDeliveryResult({
      runId: run.runId,
      outcome: delivery.outcome,
      contextPackIdentity: delivery.contextPackIdentity,
      durationMs: delivery.durationMs,
    });
    return { record: run, delivery: receipt, content: delivery.content };
  }

  insertRun(record: Omit<RunCoordinationRecord, 'runStopResult'>): RunCoordinationRecord {
    const validated = parseRunRecord({ ...record, runStopResult: null });
    this.db.run(
      `INSERT INTO ar_run_coordination_records
         (run_id, turn_id, agent_registration_id, connector_installation_id,
          agent_session_generation,
          native_session_id, native_turn_id, context_permission_generation,
          deletion_generation_observed, observability, state, run_stop_result, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      validated.runId,
      validated.turnId,
      validated.agentRegistrationId,
      validated.connectorInstallationId,
      validated.agentSessionGeneration,
      validated.nativeSessionId,
      validated.nativeTurnId,
      validated.contextPermissionGeneration,
      validated.deletionGenerationObserved,
      validated.observability,
      validated.state,
      Date.now(),
    );
    const created = this.findRunByTurnId(validated.turnId);
    if (created === null) {
      throw new AgentRuntimeStateCorrupt();
    }
    return created;
  }

  findRunByTurnId(turnId: string): RunCoordinationRecord | null {
    const row = this.db.get<RunRow>(
      `SELECT run_id, turn_id, agent_registration_id, connector_installation_id,
              agent_session_generation,
              native_session_id, native_turn_id, context_permission_generation,
              deletion_generation_observed, observability, state, run_stop_result
       FROM ar_run_coordination_records
       WHERE turn_id = ?`,
      turnId,
    );
    if (row === undefined) {
      return null;
    }
    return parseRunRecord({
      runId: row.run_id,
      turnId: row.turn_id,
      agentRegistrationId: row.agent_registration_id,
      connectorInstallationId: row.connector_installation_id,
      agentSessionGeneration: row.agent_session_generation,
      nativeSessionId: row.native_session_id,
      nativeTurnId: row.native_turn_id,
      contextPermissionGeneration: row.context_permission_generation,
      deletionGenerationObserved: row.deletion_generation_observed,
      observability: row.observability,
      state: row.state,
      runStopResult: row.run_stop_result,
    });
  }

  findRunById(runId: string): RunCoordinationRecord | null {
    const row = this.db.get<RunRow>(
      `SELECT run_id, turn_id, agent_registration_id, connector_installation_id,
              agent_session_generation, native_session_id, native_turn_id,
              context_permission_generation, deletion_generation_observed,
              observability, state, run_stop_result
       FROM ar_run_coordination_records WHERE run_id = ?`,
      runId,
    );
    return row === undefined ? null : this.toRunRecord(row);
  }

  findLatestOpenRunForSession(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    agentSessionGeneration: number;
    nativeSessionId: string;
  }): RunCoordinationRecord | null {
    const row = this.db.get<RunRow>(
      `SELECT run_id, turn_id, agent_registration_id, connector_installation_id,
              agent_session_generation, native_session_id, native_turn_id,
              context_permission_generation, deletion_generation_observed,
              observability, state, run_stop_result
       FROM ar_run_coordination_records
       WHERE agent_registration_id = ?
         AND connector_installation_id = ?
         AND agent_session_generation = ?
         AND native_session_id = ?
         AND state = 'OPEN'
       ORDER BY created_at_ms DESC, run_id DESC
       LIMIT 1`,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.agentSessionGeneration,
      input.nativeSessionId,
    );
    return row === undefined ? null : this.toRunRecord(row);
  }

  listOpenRuns(limit: number): readonly RunCoordinationRecord[] {
    return this.db.all<RunRow>(
      `SELECT run_id, turn_id, agent_registration_id, connector_installation_id,
              agent_session_generation, native_session_id, native_turn_id,
              context_permission_generation, deletion_generation_observed,
              observability, state, run_stop_result
       FROM ar_run_coordination_records
       WHERE state = 'OPEN'
       ORDER BY created_at_ms DESC, run_id DESC LIMIT ?`,
      limit,
    ).map((row) => this.toRunRecord(row));
  }

  insertDeliveryResult(input: {
    runId: string;
    outcome: CommittedContextDeliveryOutcome;
    contextPackIdentity: string | null;
    durationMs: number;
  }): ContextDeliveryResult {
    const deliveryId = randomUUID();
    const validated = parseDeliveryResult({
      deliveryId,
      runId: input.runId,
      outcome: input.outcome,
      contextPackIdentity: input.contextPackIdentity,
      durationMs: input.durationMs,
    });
    this.db.run(
      `INSERT INTO ar_context_delivery_results
         (delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      validated.deliveryId,
      validated.runId,
      validated.outcome,
      validated.contextPackIdentity,
      validated.durationMs,
      Date.now(),
    );
    return validated;
  }

  latestDeliveryResult(runId: string): ContextDeliveryResult | null {
    const row = this.db.get<{
      delivery_id: string;
      run_id: string;
      outcome: string;
      context_pack_identity: string | null;
      duration_ms: number;
    }>(
      `SELECT delivery_id, run_id, outcome, context_pack_identity, duration_ms
       FROM ar_context_delivery_results WHERE run_id = ?`,
      runId,
    );
    if (row === undefined) {
      return null;
    }
    return parseDeliveryResult({
      deliveryId: row.delivery_id,
      runId: row.run_id,
      outcome: row.outcome,
      contextPackIdentity: row.context_pack_identity,
      durationMs: row.duration_ms,
    });
  }

  deleteAllRuns(): number {
    return this.db.transaction(() => {
      this.db.run('DELETE FROM ar_context_delivery_results');
      return this.db.run('DELETE FROM ar_run_coordination_records').changes;
    });
  }

  deleteRunsForAgentOutsideSession(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    agentSessionGeneration: number;
    activeNativeSessionIds: readonly string[];
  }): number {
    const keepNativeSessions = [...new Set(input.activeNativeSessionIds)].sort();
    return this.db.transaction(() => {
      const sessionPlaceholders = keepNativeSessions.map(() => '?').join(', ');
      const keepPredicate = keepNativeSessions.length === 0
        ? '0'
        : `connector_installation_id = ? AND agent_session_generation = ?
           AND native_session_id IN (${sessionPlaceholders})`;
      const parameters = keepNativeSessions.length === 0
        ? [input.agentRegistrationId]
        : [
            input.agentRegistrationId,
            input.connectorInstallationId,
            input.agentSessionGeneration,
            ...keepNativeSessions,
          ];
      this.db.run(
        `DELETE FROM ar_context_delivery_results
         WHERE run_id IN (
           SELECT run_id FROM ar_run_coordination_records
           WHERE agent_registration_id = ? AND NOT (${keepPredicate})
         )`,
        ...parameters,
      );
      return this.db.run(
        `DELETE FROM ar_run_coordination_records
         WHERE agent_registration_id = ? AND NOT (${keepPredicate})`,
        ...parameters,
      ).changes;
    });
  }

  recordRunStopResult(runId: string, result: string): boolean {
    const updated = this.db.run(
      'UPDATE ar_run_coordination_records SET run_stop_result = ? WHERE run_id = ?',
      result,
      runId,
    );
    return updated.changes === 1;
  }

  private toRunRecord(row: RunRow): RunCoordinationRecord {
    return parseRunRecord({
      runId: row.run_id,
      turnId: row.turn_id,
      agentRegistrationId: row.agent_registration_id,
      connectorInstallationId: row.connector_installation_id,
      agentSessionGeneration: row.agent_session_generation,
      nativeSessionId: row.native_session_id,
      nativeTurnId: row.native_turn_id,
      contextPermissionGeneration: row.context_permission_generation,
      deletionGenerationObserved: row.deletion_generation_observed,
      observability: row.observability,
      state: row.state,
      runStopResult: row.run_stop_result,
    });
  }
}

function parseRunRecord(value: unknown): RunCoordinationRecord {
  const parsed = RunCoordinationRecordSchema.safeParse(value);
  if (!parsed.success) {
    throw new AgentRuntimeStateCorrupt();
  }
  return parsed.data;
}

function parseDeliveryResult(value: unknown): ContextDeliveryResult {
  const parsed = ContextDeliveryResultSchema.safeParse(value);
  if (!parsed.success) {
    throw new AgentRuntimeStateCorrupt();
  }
  return parsed.data;
}
