import { sourceExactRefAvailable } from './source-capability-lineage.js';
import type { CorrectProblemAssociation } from '../../modules/cognition/problem-association.js';
import type { ProblemSourceRef } from '../../modules/cognition/problem-thread.js';
import type { SqliteDatabase } from './database.js';

export function readProblemAssociationReceipt(db: SqliteDatabase, commandId: string) {
  const row = db.get<{
    command_id: string;
    episode_id: string;
    from_problem_id: string;
    to_problem_id: string;
    accepted_episode_revision: number;
    evidence_source_id: string;
    evidence_source_revision_id: string;
    evidence_span_id: string;
  }>('SELECT * FROM cg_problem_association_revisions WHERE command_id = ?', commandId);
  return row === undefined
    ? null
    : {
        commandId: row.command_id,
        episodeId: row.episode_id,
        fromProblemId: row.from_problem_id,
        toProblemId: row.to_problem_id,
        acceptedEpisodeRevision: row.accepted_episode_revision,
        evidence: { sourceId: row.evidence_source_id, sourceRevisionId: row.evidence_source_revision_id, evidenceSpanId: row.evidence_span_id },
      };
}

export function listProblemEpisodeAssociations(db: SqliteDatabase, problemId: string, after: { createdAtMs: number; episodeId: string } | null) {
  const rows = db.all<{
    episode_id: string;
    problem_id: string;
    revision: number;
    execution_id: string | null;
    original_problem_id: string | null;
    origin_kind: 'WORKSHOP' | 'AGENT_TURN' | 'HISTORY_EVIDENCE';
    outcome_state: 'SATISFIED' | 'UNSATISFIED' | 'UNKNOWN';
    association_valid: number;
    created_at_ms: number;
  }>(
    `SELECT episode.*, execution.problem_id AS original_problem_id FROM cg_problem_episodes AS episode
      LEFT JOIN ac_executions AS execution ON execution.execution_id = episode.execution_id
      WHERE episode.problem_id = ? AND (? IS NULL OR episode.created_at_ms < ? OR
        (episode.created_at_ms = ? AND episode.episode_id < ?))
      ORDER BY episode.created_at_ms DESC, episode.episode_id DESC LIMIT 51`,
    problemId,
    after?.createdAtMs ?? null,
    after?.createdAtMs ?? null,
    after?.createdAtMs ?? null,
    after?.episodeId ?? null,
  );
  const items = rows.slice(0, 50).map((row) => ({
    episodeId: row.episode_id,
    problemId: row.problem_id,
    revision: row.revision,
    executionId: row.execution_id,
    originalExecutionProblemId: row.original_problem_id,
    originKind: row.origin_kind,
    outcomeState: row.outcome_state,
    associationValid: row.association_valid === 1 && problemAssociationCurrent(db, row.episode_id),
    createdAtMs: row.created_at_ms,
  }));
  const last = items.at(-1);
  return { items, nextCursor: rows.length > 50 && last !== undefined ? { createdAtMs: last.createdAtMs, episodeId: last.episodeId } : null };
}

export function correctProblemEpisodeAssociation(
  db: SqliteDatabase,
  input: CorrectProblemAssociation,
  commandId: string,
  evidence: ProblemSourceRef,
  nowMs: number,
  publish: (problemId: string, nowMs: number) => void,
) {
  db.run(
    `INSERT INTO cg_problem_association_revisions
    (command_id, episode_id, from_problem_id, to_problem_id, accepted_episode_revision,
     evidence_source_id, evidence_source_revision_id, evidence_span_id, created_at_ms) VALUES (?,?,?,?,?,?,?,?,?)`,
    commandId,
    input.episodeId,
    input.fromProblemId,
    input.toProblemId,
    input.expectedEpisodeRevision + 1,
    evidence.sourceId,
    evidence.sourceRevisionId,
    evidence.evidenceSpanId,
    nowMs,
  );
  const changed = db.run(
    `UPDATE cg_problem_episodes SET problem_id = ?, revision = revision + 1,
    association_command_id = ?, association_valid = 1, outcome_state = 'UNKNOWN', observability = 'UNKNOWN', updated_at_ms = ?
    WHERE episode_id = ? AND problem_id = ? AND revision = ?`,
    input.toProblemId,
    commandId,
    nowMs,
    input.episodeId,
    input.fromProblemId,
    input.expectedEpisodeRevision,
  ).changes;
  if (changed !== 1) throw new Error('PROBLEM_ASSOCIATION_REVISION_CONFLICT');
  for (const [id, revision] of [
    [input.fromProblemId, input.expectedFromProblemRevision],
    [input.toProblemId, input.expectedToProblemRevision],
  ] as const) {
    // A success observed for the former goal is not evidence of satisfying the new goal.
    const count = db.run(
      `UPDATE cg_problem_threads SET revision = revision + 1, updated_at_ms = ?,
      change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads),
      status = CASE WHEN status = 'RESOLVED' THEN 'OPEN' ELSE status END,
      latest_episode_id = (SELECT episode_id FROM cg_problem_episodes WHERE problem_id = ? AND association_valid = 1
        ORDER BY created_at_ms DESC, episode_id DESC LIMIT 1)
      WHERE problem_id = ? AND revision = ?`,
      nowMs,
      id,
      id,
      revision,
    ).changes;
    if (count !== 1) throw new Error('PROBLEM_ASSOCIATION_REVISION_CONFLICT');
    publish(id, nowMs);
  }
  return readProblemAssociationReceipt(db, commandId)!;
}

/** Deleting correction evidence invalidates its current relation; never resurrect a known-wrong old relation. */
export function invalidateProblemAssociations(db: SqliteDatabase, sourceId: string, nowMs: number, changed: Set<string>): boolean {
  const rows = db.all<{ episode_id: string; problem_id: string }>(
    `SELECT episode.episode_id, episode.problem_id
    FROM cg_problem_episodes AS episode JOIN cg_problem_association_revisions AS correction
    ON correction.command_id = episode.association_command_id
    WHERE correction.evidence_source_id = ? AND episode.association_valid = 1 ORDER BY episode.episode_id LIMIT 25`,
    sourceId,
  );
  for (const row of rows) {
    db.run(
      `UPDATE cg_problem_episodes SET association_valid = 0, revision = revision + 1,
      outcome_state = 'UNKNOWN', observability = 'UNKNOWN', updated_at_ms = ? WHERE episode_id = ?`,
      nowMs,
      row.episode_id,
    );
    db.run(
      `UPDATE cg_problem_threads SET status = CASE WHEN status = 'RESOLVED' THEN 'OPEN' ELSE status END,
      latest_episode_id = (SELECT episode_id FROM cg_problem_episodes WHERE problem_id = ? AND association_valid = 1
        ORDER BY created_at_ms DESC, episode_id DESC LIMIT 1) WHERE problem_id = ?`,
      row.problem_id,
      row.problem_id,
    );
    changed.add(row.problem_id);
  }
  return rows.length < 25;
}

export function problemAssociationEvidence(db: SqliteDatabase, episodeId: string): ProblemSourceRef | null {
  const row = db.get<{ source_id: string; source_revision_id: string; evidence_span_id: string }>(
    `SELECT correction.evidence_source_id AS source_id, correction.evidence_source_revision_id AS source_revision_id,
      correction.evidence_span_id FROM cg_problem_episodes AS episode JOIN cg_problem_association_revisions AS correction
      ON correction.command_id = episode.association_command_id WHERE episode.episode_id = ?`,
    episodeId,
  );
  return row === undefined ? null : { sourceId: row.source_id, sourceRevisionId: row.source_revision_id, evidenceSpanId: row.evidence_span_id };
}

export function problemAssociationCurrent(db: SqliteDatabase, episodeId: string): boolean {
  const episode = db.get<{ association_valid: number }>('SELECT association_valid FROM cg_problem_episodes WHERE episode_id = ?', episodeId);
  if (episode?.association_valid !== 1) return false;
  const evidence = problemAssociationEvidence(db, episodeId);
  return evidence === null || sourceExactRefAvailable(db, evidence);
}
