import type { SqliteDatabase } from './database.js';

export interface ClosedHistoryEpisode {
  readonly rowid: number;
  readonly episodeId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly nativeSessionId: string;
  readonly startSeq: number;
  readonly endSeq: number;
}

/** A bounded upgrade scan and native identity reads within the original Cognition owner. */
export class SqliteCognitionProblemHistoryStore {
  constructor(private readonly db: SqliteDatabase) {}

  candidate(episodeId: string): ClosedHistoryEpisode | null {
    return (
      this.db.get<ClosedHistoryEpisode>(
        `SELECT episode.rowid,episode.episode_id AS episodeId,subject.agent_registration_id AS agentRegistrationId,
       subject.connector_installation_id AS connectorInstallationId,subject.native_session_id AS nativeSessionId,
       episode.start_seq AS startSeq,episode.end_seq AS endSeq
       FROM cg_conversation_episodes AS episode JOIN cg_distillation_states AS subject USING (subject_key)
       WHERE episode.episode_id = ? AND episode.status = 'CLOSED' AND subject.subject_kind = 'CONVERSATION_STREAM'
         AND subject.contiguous_covered_through_seq >= episode.end_seq
         AND EXISTS (SELECT 1 FROM cg_coverage_segments AS covered WHERE covered.episode_id = episode.episode_id
           AND covered.kind = 'COVERED' AND json_extract(covered.boundary_review_json,'$.decision') = 'CLOSE')`,
        episodeId,
      ) ?? null
    );
  }

  page(): { readonly after: number; readonly rows: readonly { rowid: number; episodeId: string }[] } | null {
    const after = this.db.get<{ after: number | null }>('SELECT history_episode_after_rowid AS after FROM cg_owner_state WHERE owner_id = 1')?.after;
    if (after == null) return null;
    return {
      after,
      rows: this.db.all<{ rowid: number; episodeId: string }>(
        `SELECT rowid,episode_id AS episodeId FROM cg_conversation_episodes
       WHERE rowid > ? AND status = 'CLOSED' ORDER BY rowid LIMIT 20`,
        after,
      ),
    };
  }

  advance(after: number, rows: readonly { rowid: number }[]): void {
    if (
      this.db.run(
        'UPDATE cg_owner_state SET history_episode_after_rowid = ? WHERE owner_id = 1 AND history_episode_after_rowid = ?',
        rows.length < 20 ? null : rows.at(-1)!.rowid,
        after,
      ).changes !== 1
    )
      throw new Error('COGNITION_HISTORY_SCAN_STALE');
  }

  nativeRange(candidate: ClosedHistoryEpisode) {
    return this.db.all<{
      nativeTurnId: string;
      eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
      sourceRevisionId: string;
      sourceId: string;
      acceptanceSeq: number;
    }>(
      `SELECT turn.native_turn_id AS nativeTurnId,turn.event_kind AS eventKind,turn.source_revision_id AS sourceRevisionId,
       revision.source_id AS sourceId,turn.acceptance_seq AS acceptanceSeq FROM se_connector_turns AS turn
       JOIN se_source_revisions AS revision ON revision.source_revision_id = turn.source_revision_id WHERE turn.agent_registration_id = ?
       AND turn.connector_installation_id = ? AND turn.native_session_id = ? AND acceptance_order_known = 1
       AND acceptance_seq BETWEEN ? AND ? ORDER BY acceptance_seq LIMIT 21`,
      candidate.agentRegistrationId,
      candidate.connectorInstallationId,
      candidate.nativeSessionId,
      candidate.startSeq,
      candidate.endSeq,
    );
  }

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }
}
