import {
  RUN_SUGGESTION_REASON_ORDER,
  type AgentRunControlsRepository,
  type DismissRunSuggestionResult,
  type EndRunCoordinationResult,
} from '../../modules/agent-runtime/agent-run-controls.js';
import type { RunSuggestionReason } from '../../modules/agent-runtime/agent-runtime-contract.js';
import { AgentRuntimeStateCorrupt } from '../../modules/agent-runtime/agent-runtime-errors.js';
import type { SqliteDatabase } from './database.js';
import { parseRunRow, RUN_COLUMNS, type RunRow } from './agent-runtime-repository-records.js';

/** SQLite persistence for AgentRuntime-owned end and dismissal state. */
export class SqliteAgentRunControlsRepository implements AgentRunControlsRepository {
  constructor(private readonly db: SqliteDatabase) {}

  end(input: Parameters<AgentRunControlsRepository['end']>[0]): EndRunCoordinationResult {
    return this.db.transaction(() => {
      const replay = this.db.get<{ run_id: string }>('SELECT run_id FROM ar_run_coordination_records WHERE end_command_id = ?', input.commandId);
      if (replay !== undefined) {
        if (replay.run_id !== input.runId) return 'COMMAND_CONFLICT';
        const record = this.findRun(input.runId);
        if (record === null) throw new AgentRuntimeStateCorrupt();
        return { outcome: 'ENDED', record, changed: false };
      }
      const run = this.findRun(input.runId);
      if (run === null) return 'RUN_NOT_FOUND';
      if (run.state === 'ENDED') return { outcome: 'ALREADY_ENDED', record: run, changed: false };
      if (run.revision !== input.expectedRevision) return 'REVISION_CONFLICT';
      const updated = this.db.run(
        `UPDATE ar_run_coordination_records
         SET state = 'ENDED', close_reason = 'USER_END_COORDINATION', closed_at_ms = ?,
             end_command_id = ?, revision = revision + 1
         WHERE run_id = ? AND state = 'OPEN' AND revision = ?`,
        input.endedAtMs,
        input.commandId,
        input.runId,
        input.expectedRevision,
      );
      const record = this.findRun(input.runId);
      if (updated.changes !== 1 || record === null) throw new AgentRuntimeStateCorrupt();
      return { outcome: 'ENDED', record, changed: true };
    });
  }

  dismiss(input: Parameters<AgentRunControlsRepository['dismiss']>[0]): DismissRunSuggestionResult {
    return this.db.transaction(() => {
      const run = this.findRun(input.runId);
      if (run === null) return 'RUN_NOT_FOUND';
      if (run.state !== 'OPEN') return 'RUN_NOT_OPEN';
      if (run.dismissedReasons.includes(input.reason)) return { record: run, changed: false };
      const reasons: RunSuggestionReason[] = RUN_SUGGESTION_REASON_ORDER.filter((reason) => reason === input.reason || run.dismissedReasons.includes(reason));
      const updated = this.db.run(
        `UPDATE ar_run_coordination_records
         SET dismissed_reasons = ?, revision = revision + 1
         WHERE run_id = ?`,
        JSON.stringify(reasons),
        input.runId,
      );
      const record = this.findRun(input.runId);
      if (updated.changes !== 1 || record === null) throw new AgentRuntimeStateCorrupt();
      return { record, changed: true };
    });
  }

  recordStopResult(runId: string, result: string): boolean {
    const updated = this.db.run(
      `UPDATE ar_run_coordination_records
       SET revision = CASE WHEN run_stop_result = ? THEN revision ELSE revision + 1 END,
           run_stop_result = ?
       WHERE run_id = ?`,
      result,
      result,
      runId,
    );
    return updated.changes === 1;
  }

  private findRun(runId: string) {
    const row = this.db.get<RunRow>(`${RUN_COLUMNS} FROM ar_run_coordination_records WHERE run_id = ?`, runId);
    return row === undefined ? null : parseRunRow(row);
  }
}
