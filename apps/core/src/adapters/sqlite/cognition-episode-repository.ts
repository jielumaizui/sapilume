import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import type { ConversationEpisodeRecord, CoverageSegmentInsert } from '../../modules/cognition/cognition-persistence-contract.js';
import type { SqliteDatabase } from './database.js';

export interface UnresolvedCoverageSegment {
  readonly segment_id: string;
  readonly operation_id: string | null;
  readonly subject_key: string;
  readonly start_seq: number;
  readonly end_seq: number;
  readonly created_at_ms: number;
  readonly gap_code: string;
}

/** Owner-local persistence for episode grouping and coverage-frontier derivation. */
export class CognitionEpisodeRepository {
  constructor(private readonly db: SqliteDatabase) {}

  insertSegment(record: CoverageSegmentInsert): void {
    const changed = this.db.run(
      `INSERT INTO cg_coverage_segments
         (segment_id, subject_key, episode_id, contract_version, channel, kind, start_seq, end_seq,
          scan_through_seq, partial_through_ordinal,
          source_revision_refs_json, evidence_span_refs_json, overlap_revision_refs_json,
          window_status, window_result_json, boundary_review_json, revisit_trigger,
          gap_code, operation_id, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.segmentId,
      record.subjectKey,
      record.episodeId,
      record.contractVersion,
      record.channel,
      record.kind,
      record.startSeq,
      record.endSeq,
      record.scanThroughSeq,
      record.partialThroughOrdinal,
      JSON.stringify(record.sourceRevisionRefs),
      JSON.stringify(record.evidenceSpanRefs),
      record.overlapRevisionRefs === null ? null : JSON.stringify(record.overlapRevisionRefs),
      record.windowStatus,
      record.windowResult === null ? null : JSON.stringify(record.windowResult),
      record.boundaryReview === null ? null : JSON.stringify(record.boundaryReview),
      record.revisitTrigger,
      record.gapCode,
      record.operationId,
      record.createdAtMs,
    ).changes;
    if (changed !== 1) throw new CognitionStateCorrupt();
  }

  hasSegment(subjectKey: string, kind: string, gapCode: string, startSeq: number): boolean {
    return (
      this.db.get(
        `SELECT 1 AS present FROM cg_coverage_segments
       WHERE subject_key = ? AND kind = ? AND gap_code = ? AND start_seq = ? LIMIT 1`,
        subjectKey,
        kind,
        gapCode,
        startSeq,
      ) !== undefined
    );
  }

  unresolvedSegments(kind: 'HOLE' | 'OPEN_TAIL', afterSegmentId: string, limit: number): readonly UnresolvedCoverageSegment[] {
    return this.db.all<UnresolvedCoverageSegment>(
      `SELECT gap.segment_id, gap.operation_id, gap.subject_key,
              gap.start_seq, gap.end_seq, gap.created_at_ms, gap.gap_code
       FROM cg_coverage_segments AS gap
       WHERE gap.kind = ? AND gap.segment_id > ? AND NOT EXISTS (
         SELECT 1 FROM cg_coverage_segments AS covered
         WHERE covered.subject_key = gap.subject_key AND covered.channel = gap.channel
           AND covered.kind = 'COVERED' AND covered.created_at_ms >= gap.created_at_ms
           AND covered.start_seq <= gap.start_seq AND covered.end_seq >= gap.end_seq
       ) ORDER BY gap.segment_id LIMIT ?`,
      kind,
      afterSegmentId,
      limit,
    );
  }

  getOpen(subjectKey: string): ConversationEpisodeRecord | null {
    const row = this.db.get<{
      episode_id: string;
      subject_key: string;
      episode_seq: number;
      status: 'OPEN' | 'CLOSED';
      start_seq: number;
      end_seq: number;
      boundary_reason_code: string;
      open_claim_span_refs_json: string;
      processor_version: string;
      created_at_ms: number;
      updated_at_ms: number;
      closed_at_ms: number | null;
    }>(
      `SELECT * FROM cg_conversation_episodes
         WHERE subject_key = ? AND status = 'OPEN' LIMIT 1`,
      subjectKey,
    );
    if (row === undefined) return null;
    const openClaims = JSON.parse(row.open_claim_span_refs_json) as unknown;
    if (!Array.isArray(openClaims) || openClaims.some((value) => typeof value !== 'string')) {
      throw new CognitionStateCorrupt();
    }
    return {
      episodeId: row.episode_id,
      subjectKey: row.subject_key,
      episodeSeq: row.episode_seq,
      status: row.status,
      startSeq: row.start_seq,
      endSeq: row.end_seq,
      boundaryReasonCode: row.boundary_reason_code,
      openClaimSpanRefs: openClaims,
      processorVersion: row.processor_version,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
      closedAtMs: row.closed_at_ms,
    };
  }

  create(input: {
    readonly episodeId: string;
    readonly subjectKey: string;
    readonly startSeq: number;
    readonly processorVersion: string;
    readonly createdAtMs: number;
  }): ConversationEpisodeRecord {
    const next = this.db.get<{ episode_seq: number }>(
      `SELECT COALESCE(MAX(episode_seq), 0) + 1 AS episode_seq
       FROM cg_conversation_episodes WHERE subject_key = ?`,
      input.subjectKey,
    );
    if (next === undefined) throw new CognitionStateCorrupt();
    const changed = this.db.run(
      `INSERT INTO cg_conversation_episodes
         (episode_id, subject_key, episode_seq, status, start_seq, end_seq,
          boundary_reason_code, open_claim_span_refs_json, processor_version,
          created_at_ms, updated_at_ms, closed_at_ms)
       VALUES (?, ?, ?, 'OPEN', ?, ?, 'WINDOW_STARTED', '[]', ?, ?, ?, NULL)`,
      input.episodeId,
      input.subjectKey,
      next.episode_seq,
      input.startSeq,
      input.startSeq,
      input.processorVersion,
      input.createdAtMs,
      input.createdAtMs,
    ).changes;
    if (changed !== 1) throw new CognitionStateCorrupt();
    const created = this.getOpen(input.subjectKey);
    if (created?.episodeId !== input.episodeId) throw new CognitionStateCorrupt();
    return created;
  }

  update(input: {
    readonly episodeId: string;
    readonly endSeq: number;
    readonly boundaryReasonCode: string;
    readonly openClaimSpanRefs: readonly string[];
    readonly close: boolean;
    readonly updatedAtMs: number;
  }): void {
    const changed = this.db.run(
      `UPDATE cg_conversation_episodes
       SET end_seq = MAX(end_seq, ?), boundary_reason_code = ?,
           open_claim_span_refs_json = ?, status = ?, updated_at_ms = ?, closed_at_ms = ?
       WHERE episode_id = ? AND status = 'OPEN'`,
      input.endSeq,
      input.boundaryReasonCode,
      JSON.stringify(input.openClaimSpanRefs),
      input.close ? 'CLOSED' : 'OPEN',
      input.updatedAtMs,
      input.close ? input.updatedAtMs : null,
      input.episodeId,
    ).changes;
    if (changed !== 1) throw new CognitionStateCorrupt();
  }

  scanProgress(subjectKey: string): {
    readonly scanThroughSeq: number;
    readonly partialThroughOrdinal: number;
  } {
    const row = this.db.get<{ scan_through_seq: number; partial_through_ordinal: number }>(
      `SELECT scan_through_seq, partial_through_ordinal FROM (
         SELECT contiguous_covered_through_seq AS scan_through_seq,
                partial_covered_through_ordinal AS partial_through_ordinal,
                updated_at_ms AS ordered_at
         FROM cg_distillation_states WHERE subject_key = ?
         UNION ALL
         SELECT scan_through_seq, partial_through_ordinal, created_at_ms AS ordered_at
         FROM cg_coverage_segments
         WHERE subject_key = ? AND channel = 'AUTOMATIC' AND kind <> 'OPEN_TAIL'
       ) ORDER BY scan_through_seq DESC, partial_through_ordinal DESC, ordered_at DESC LIMIT 1`,
      subjectKey,
      subjectKey,
    );
    if (row === undefined) throw new CognitionStateCorrupt();
    return {
      scanThroughSeq: row.scan_through_seq,
      partialThroughOrdinal: row.partial_through_ordinal,
    };
  }

  contiguousThrough(subjectKey: string, candidateEndSeq: number): number {
    const state = this.db.get<{ cursor: number }>(
      `SELECT contiguous_covered_through_seq AS cursor
       FROM cg_distillation_states WHERE subject_key = ?`,
      subjectKey,
    );
    if (state === undefined) throw new CognitionStateCorrupt();
    const unresolved = this.db.get<{ present: number }>(
      `SELECT 1 AS present FROM cg_coverage_segments AS gap
       WHERE gap.subject_key = ? AND gap.channel = 'AUTOMATIC'
         AND gap.kind IN ('HOLE', 'OPEN_TAIL') AND gap.start_seq <= ?
         AND NOT EXISTS (
           SELECT 1 FROM cg_coverage_segments AS covered
           WHERE covered.subject_key = gap.subject_key AND covered.channel = 'AUTOMATIC'
             AND covered.kind = 'COVERED' AND covered.start_seq <= gap.start_seq
             AND covered.end_seq >= gap.end_seq AND covered.created_at_ms >= gap.created_at_ms
         ) LIMIT 1`,
      subjectKey,
      candidateEndSeq,
    );
    if (unresolved !== undefined) return state.cursor;
    const covered = this.db.get<{ covered_through: number | null }>(
      `SELECT MAX(scan_through_seq) AS covered_through FROM cg_coverage_segments
       WHERE subject_key = ? AND channel = 'AUTOMATIC' AND kind = 'COVERED'
         AND end_seq <= ?`,
      subjectKey,
      candidateEndSeq,
    );
    return Math.max(state.cursor, covered?.covered_through ?? 0);
  }
}
