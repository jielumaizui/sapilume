import { randomUUID } from 'node:crypto';
import { type AgentRunDeletionOperation, DataLifecycleStateCorrupt } from '../../modules/data-lifecycle/data-lifecycle.js';
import type { SqliteDatabase } from './database.js';

/** Narrow SQLite mapping used only by the canonical DataLifecycle repository. */
export class SqliteAgentRunDeletionStore {
  constructor(private readonly db: SqliteDatabase) {}

  generation(runKey: string): number {
    return (
      this.db.get<{ generation: number }>(
        `SELECT generation FROM dl_deletion_generations
         WHERE target_type = 'agent_run' AND target_key = ?`,
        runKey,
      )?.generation ?? 0
    );
  }

  bumpGeneration(runKey: string, nowMs: number): number {
    this.db.run(
      `INSERT INTO dl_deletion_generations (target_type, target_key, generation, updated_at_ms)
       VALUES ('agent_run', ?, 1, ?)
       ON CONFLICT(target_type, target_key) DO UPDATE SET
         generation = generation + 1, updated_at_ms = excluded.updated_at_ms`,
      runKey,
      nowMs,
    );
    if (
      this.db.run(
        `UPDATE dl_owner_generation_watermarks
         SET deletion_generation = deletion_generation + 1, updated_at_ms = ?
         WHERE metadata_id = 1`,
        nowMs,
      ).changes !== 1
    )
      throw new DataLifecycleStateCorrupt();
    const generation = this.generation(runKey);
    if (generation < 1) throw new DataLifecycleStateCorrupt();
    return generation;
  }

  latestTombstone(runKey: string): { readonly generation: number } | null {
    return (
      this.db.get<{ generation: number }>(
        `SELECT generation FROM dl_deletion_tombstones
         WHERE target_type = 'agent_run' AND target_key = ?`,
        runKey,
      ) ?? null
    );
  }

  find(operationId: string): AgentRunDeletionOperation | null {
    const row = this.db.get<{
      operation_id: string;
      agent_run_id: string;
      target_key: string;
      request_fingerprint: string;
      deletion_generation: number;
      status: string;
    }>(
      `SELECT operation_id, agent_run_id, target_key, request_fingerprint,
              deletion_generation, status
       FROM dl_lifecycle_operations
       WHERE operation_id = ? AND operation_kind = 'DELETE_AGENT_RUN'`,
      operationId,
    );
    if (row === undefined || !['WAITING', 'PARTIAL', 'FAILED', 'COMPLETED'].includes(row.status)) return null;
    return {
      operationId: row.operation_id,
      runId: row.agent_run_id,
      runKey: row.target_key,
      requestFingerprint: row.request_fingerprint,
      deletionGeneration: row.deletion_generation,
      status: row.status as AgentRunDeletionOperation['status'],
    };
  }

  findByRunId(runId: string): AgentRunDeletionOperation | null {
    const operationId = this.db.get<{ operation_id: string }>(
      `SELECT operation_id FROM dl_lifecycle_operations
       WHERE agent_run_id = ? AND operation_kind = 'DELETE_AGENT_RUN'
       ORDER BY created_at_ms DESC, operation_id DESC LIMIT 1`,
      runId,
    )?.operation_id;
    return operationId === undefined ? null : this.find(operationId);
  }

  create(input: AgentRunDeletionOperation & { readonly participantNames: readonly string[]; readonly nowMs: number }): void {
    this.db.run(
      `INSERT INTO dl_deletion_tombstones (
         tombstone_id, target_type, target_key, generation, source_generation, source_id, created_at_ms
       ) VALUES (?, 'agent_run', ?, ?, NULL, NULL, ?)`,
      randomUUID(),
      input.runKey,
      input.deletionGeneration,
      input.nowMs,
    );
    this.db.run(
      `INSERT INTO dl_lifecycle_operations (
         operation_id, operation_kind, target_type, target_key, source_id,
         deletion_generation, source_generation, status, created_at_ms,
         completed_at_ms, agent_run_id, request_fingerprint
       ) VALUES (?, 'DELETE_AGENT_RUN', 'agent_run', ?, NULL, ?, NULL,
                 'WAITING', ?, NULL, ?, ?)`,
      input.operationId,
      input.runKey,
      input.deletionGeneration,
      input.nowMs,
      input.runId,
      input.requestFingerprint,
    );
    for (const [participantOrder, participantName] of input.participantNames.entries()) {
      this.db.run(
        `INSERT INTO dl_lifecycle_participant_results (
           operation_id, participant_name, participant_order, status, attempts,
           due_at_ms, completed_at_ms
         ) VALUES (?, ?, ?, 'pending', 0, ?, NULL)`,
        input.operationId,
        participantName,
        participantOrder,
        input.nowMs,
      );
    }
  }
}
