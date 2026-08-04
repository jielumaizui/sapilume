import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';
import {
  AgentRuntimeStateCorrupt,
  type AgentRuntimeRepository,
} from '../../modules/agent-runtime/agent-runtime.js';
import type {
  ContextDeliveryOutcome,
  ContextDeliveryResult,
  RunCoordinationRecord,
} from '../../modules/agent-runtime/agent-runtime-contract.js';
import type { TurnDelivery } from '../../modules/agent-runtime/agent-runtime.js';

interface RunRow {
  run_id: string;
  agent_registration_id: string;
  agent_session_generation: number;
  project_id: string;
  native_session_id: string;
  native_turn_id: string;
  context_permission_generation: number;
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
      outcome: ContextDeliveryOutcome;
      contextPackIdentity: string | null;
      durationMs: number;
      content: string | null;
    },
  ): TurnDelivery {
    return this.db.transaction(() => {
      const run = this.insertRun(record);
      const receipt = this.insertDeliveryResult({
        runId: run.runId,
        outcome: delivery.outcome,
        contextPackIdentity: delivery.contextPackIdentity,
        durationMs: delivery.durationMs,
      });
      return { record: run, delivery: receipt, content: delivery.content };
    });
  }

  insertRun(record: Omit<RunCoordinationRecord, 'runStopResult'>): RunCoordinationRecord {
    this.db.run(
      `INSERT INTO ar_run_coordination_records
         (run_id, agent_registration_id, agent_session_generation, project_id,
          native_session_id, native_turn_id, context_permission_generation,
          observability, state, run_stop_result, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      record.runId,
      record.agentRegistrationId,
      record.agentSessionGeneration,
      record.projectId,
      record.nativeSessionId,
      record.nativeTurnId,
      record.contextPermissionGeneration,
      record.observability,
      record.state,
      Date.now(),
    );
    const created = this.findRun(
      record.agentRegistrationId,
      record.nativeSessionId,
      record.nativeTurnId,
    );
    if (created === null) {
      throw new AgentRuntimeStateCorrupt();
    }
    return created;
  }

  findRun(
    agentRegistrationId: string,
    nativeSessionId: string,
    nativeTurnId: string,
  ): RunCoordinationRecord | null {
    const row = this.db.get<RunRow>(
      `SELECT run_id, agent_registration_id, agent_session_generation, project_id,
              native_session_id, native_turn_id, context_permission_generation,
              observability, state, run_stop_result
       FROM ar_run_coordination_records
       WHERE agent_registration_id = ? AND native_session_id = ? AND native_turn_id = ?`,
      agentRegistrationId,
      nativeSessionId,
      nativeTurnId,
    );
    if (row === undefined) {
      return null;
    }
    return {
      runId: row.run_id,
      agentRegistrationId: row.agent_registration_id,
      agentSessionGeneration: row.agent_session_generation,
      projectId: row.project_id,
      nativeSessionId: row.native_session_id,
      nativeTurnId: row.native_turn_id,
      contextPermissionGeneration: row.context_permission_generation,
      observability: row.observability as RunCoordinationRecord['observability'],
      state: row.state as RunCoordinationRecord['state'],
      runStopResult: row.run_stop_result,
    };
  }

  insertDeliveryResult(input: {
    runId: string;
    outcome: ContextDeliveryOutcome;
    contextPackIdentity: string | null;
    durationMs: number;
  }): ContextDeliveryResult {
    const deliveryId = randomUUID();
    this.db.run(
      `INSERT INTO ar_context_delivery_results
         (delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      deliveryId,
      input.runId,
      input.outcome,
      input.contextPackIdentity,
      input.durationMs,
      Date.now(),
    );
    return {
      deliveryId,
      runId: input.runId,
      outcome: input.outcome,
      contextPackIdentity: input.contextPackIdentity,
      durationMs: input.durationMs,
    };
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
       FROM ar_context_delivery_results WHERE run_id = ? ORDER BY created_at_ms DESC LIMIT 1`,
      runId,
    );
    if (row === undefined) {
      return null;
    }
    return {
      deliveryId: row.delivery_id,
      runId: row.run_id,
      outcome: row.outcome as ContextDeliveryOutcome,
      contextPackIdentity: row.context_pack_identity,
      durationMs: row.duration_ms,
    };
  }

  deleteRunsForNativeSession(agentRegistrationId: string, nativeSessionId: string): void {
    this.db.run(
      `DELETE FROM ar_context_delivery_results
       WHERE run_id IN (
         SELECT run_id FROM ar_run_coordination_records
         WHERE agent_registration_id = ? AND native_session_id = ?
       )`,
      agentRegistrationId,
      nativeSessionId,
    );
    this.db.run(
      'DELETE FROM ar_run_coordination_records WHERE agent_registration_id = ? AND native_session_id = ?',
      agentRegistrationId,
      nativeSessionId,
    );
  }

  recordRunStopResult(runId: string, result: string): boolean {
    const updated = this.db.run(
      'UPDATE ar_run_coordination_records SET run_stop_result = ? WHERE run_id = ?',
      result,
      runId,
    );
    return updated.changes === 1;
  }
}
