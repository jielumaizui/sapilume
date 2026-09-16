import type { AgentRunFeedbackRepository, RunFeedbackLinkResult, RunFeedbackTarget } from '../../modules/agent-runtime/agent-run-feedback.js';
import { RunFactLinkRecordSchema, type RunCoordinationRecord, type RunFactLinkRecord } from '../../modules/agent-runtime/agent-runtime-contract.js';
import type { SqliteDatabase } from './database.js';
import { parseRunRow, RUN_COLUMNS, type RunRow } from './agent-runtime-repository-records.js';

interface RunFeedbackLinkRow {
  readonly link_id: string;
  readonly run_id: string;
  readonly exposure_id: string | null;
  readonly kind: string;
  readonly source_id: string | null;
  readonly source_revision_id: string | null;
  readonly evidence_span_id: string | null;
  readonly native_session_id: string | null;
  readonly native_turn_id: string | null;
  readonly cognition_id: string | null;
  readonly cognitive_revision_id: string | null;
  readonly ordinal: number | null;
  readonly command_id: string | null;
  readonly created_at_ms: number;
}

/** SQLite persistence for the AgentRuntime-owned feedback link subdomain. */
export class SqliteAgentRunFeedbackRepository implements AgentRunFeedbackRepository {
  constructor(private readonly db: SqliteDatabase) {}

  target(runId: string, exposureId: string | null): RunFeedbackTarget {
    if (this.findRun(runId) === null) return 'RUN_NOT_FOUND';
    if (exposureId === null) return 'VALID';
    return this.db.get('SELECT 1 FROM ar_context_delivery_results WHERE exposure_id = ? AND run_id = ?', exposureId, runId) === undefined
      ? 'TARGET_MISMATCH'
      : 'VALID';
  }

  findLinks(commandId: string): readonly RunFactLinkRecord[] {
    const rows = this.db.all<RunFeedbackLinkRow>(
      `SELECT link_id, run_id, exposure_id, kind, source_id, source_revision_id,
              evidence_span_id, native_session_id, native_turn_id,
              cognition_id, cognitive_revision_id, ordinal, command_id, created_at_ms
       FROM ar_run_fact_links WHERE command_id = ? AND kind = 'USER_FEEDBACK'
       ORDER BY run_id LIMIT 21`,
      commandId,
    );
    if (rows.length > 20) throw new Error('RUN_FEEDBACK_STATE_CORRUPT');
    return rows.map((row) =>
      RunFactLinkRecordSchema.parse({
        linkId: row.link_id,
        runId: row.run_id,
        exposureId: row.exposure_id,
        kind: row.kind,
        sourceId: row.source_id,
        sourceRevisionId: row.source_revision_id,
        evidenceSpanId: row.evidence_span_id,
        nativeSessionId: row.native_session_id,
        nativeTurnId: row.native_turn_id,
        cognitionId: row.cognition_id,
        cognitiveRevisionId: row.cognitive_revision_id,
        ordinal: row.ordinal,
        commandId: row.command_id,
        createdAtMs: row.created_at_ms,
      }),
    );
  }

  linkedRunsForSource(sourceId: string): readonly { readonly runId: string; readonly exposureId: string | null }[] {
    const rows = this.db.all<{ run_id: string; exposure_id: string | null }>(
      `SELECT DISTINCT run_id, exposure_id FROM ar_run_fact_links
       WHERE kind = 'USER_FEEDBACK' AND source_id = ? ORDER BY run_id, exposure_id LIMIT 21`,
      sourceId,
    );
    if (rows.length > 20) throw new Error('RUN_FEEDBACK_STATE_CORRUPT');
    return rows.map((row) => ({ runId: row.run_id, exposureId: row.exposure_id }));
  }

  link(input: Parameters<AgentRunFeedbackRepository['link']>[0]): RunFeedbackLinkResult {
    return this.db.transaction(() => {
      const target = this.target(input.runId, input.exposureId);
      if (target !== 'VALID') return target;
      const existing = this.findLinks(input.commandId).find((link) => link.runId === input.runId);
      if (existing !== undefined) {
        return existing.runId === input.runId &&
          existing.exposureId === input.exposureId &&
          existing.sourceId === input.sourceId &&
          existing.sourceRevisionId === input.sourceRevisionId &&
          existing.evidenceSpanId === input.evidenceSpanId
          ? { record: this.findRun(input.runId)!, changed: false }
          : 'CONFLICT';
      }
      this.db.run(
        `INSERT INTO ar_run_fact_links (
           link_id, run_id, exposure_id, kind, source_id, source_revision_id,
           evidence_span_id, command_id, created_at_ms
         ) VALUES (?, ?, ?, 'USER_FEEDBACK', ?, ?, ?, ?, ?)`,
        `feedback:${input.commandId}:${input.runId}`,
        input.runId,
        input.exposureId,
        input.sourceId,
        input.sourceRevisionId,
        input.evidenceSpanId,
        input.commandId,
        Date.now(),
      );
      this.db.run('UPDATE ar_run_coordination_records SET revision = revision + 1 WHERE run_id = ?', input.runId);
      return { record: this.findRun(input.runId)!, changed: true };
    });
  }

  private findRun(runId: string): RunCoordinationRecord | null {
    const row = this.db.get<RunRow>(`${RUN_COLUMNS} FROM ar_run_coordination_records WHERE run_id = ?`, runId);
    return row === undefined ? null : parseRunRow(row);
  }
}
