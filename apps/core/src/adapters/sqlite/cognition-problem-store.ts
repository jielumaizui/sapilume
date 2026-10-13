import { createHash, randomUUID } from 'node:crypto';
import type { CorrectProblemAssociation } from '../../modules/cognition/problem-association.js';
import type { ProblemSourceRef, ProblemThread } from '../../modules/cognition/problem-thread.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { SqliteDatabase } from './database.js';
import { correctProblemEpisodeAssociation, invalidateProblemAssociations, problemAssociationCurrent } from './problem-episode-associations.js';
import { sourceExactRefAvailable } from './source-capability-lineage.js';

interface ProblemRow {
  problem_id: string;
  user_id: string;
  command_id: string;
  question: string | null;
  problem_class: ProblemThread['problemClass'];
  goal_source_id: string | null;
  goal_source_revision_id: string | null;
  goal_evidence_span_id: string | null;
  revision: number;
  status: ProblemThread['status'];
  latest_episode_id: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

function decode(db: SqliteDatabase, row: ProblemRow): ProblemThread {
  const goalAvailable =
    row.goal_source_id !== null &&
    row.goal_source_revision_id !== null &&
    row.goal_evidence_span_id !== null &&
    sourceExactRefAvailable(
      db,
      { sourceId: row.goal_source_id, sourceRevisionId: row.goal_source_revision_id, evidenceSpanId: row.goal_evidence_span_id },
      row.user_id,
    );
  const associationAvailable = row.latest_episode_id === null || problemAssociationCurrent(db, row.latest_episode_id);
  const latest =
    row.status === 'RESOLVED'
      ? db.get<{ evidence_source_revision_id: string; evidence_span_id: string }>(
          `SELECT evidence_source_revision_id, evidence_span_id FROM cg_problem_outcomes WHERE episode_id = ? AND problem_id = ?
           AND association_command_id IS (SELECT association_command_id FROM cg_problem_episodes WHERE episode_id = ?)
           ORDER BY accepted_revision DESC LIMIT 1`,
          row.latest_episode_id,
          row.problem_id,
          row.latest_episode_id,
        )
      : undefined;
  const status = !goalAvailable
    ? 'CLOSED'
    : row.status === 'RESOLVED' &&
        (!associationAvailable ||
          latest === undefined ||
          !sourceExactRefAvailable(db, { sourceRevisionId: latest.evidence_source_revision_id, evidenceSpanId: latest.evidence_span_id }, row.user_id))
      ? 'OPEN'
      : row.status;
  return {
    problemId: row.problem_id,
    userId: row.user_id,
    commandId: row.command_id,
    question: goalAvailable ? row.question : null,
    problemClass: row.problem_class,
    goalSourceId: row.goal_source_id,
    goalSourceRevisionId: row.goal_source_revision_id,
    goalEvidenceSpanId: row.goal_evidence_span_id,
    revision: row.revision,
    status,
    latestEpisodeId: associationAvailable ? row.latest_episode_id : null,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

/** Cognition owns problem state and exact refs; SourceEvidence owns the text. */
export class SqliteCognitionProblemStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly readModels: ReadModelStore,
    private readonly onRevision: (problemId: string, nowMs: number) => void = () => undefined,
  ) {}

  private publish(problemId: string, nowMs: number): void {
    this.readModels.recordOwnerChange({
      space: 'workshop',
      ownerKind: 'PROBLEM_THREAD',
      ownerObjectId: problemId,
      summaryDelta: 0,
      dueAtMs: nowMs,
      createdAtMs: nowMs,
    });
    this.onRevision(problemId, nowMs);
  }

  correctAssociation(input: CorrectProblemAssociation, commandId: string, evidence: ProblemSourceRef, nowMs: number) {
    return correctProblemEpisodeAssociation(this.db, input, commandId, evidence, nowMs, (id, now) => this.publish(id, now));
  }

  findByCommand(commandId: string): ProblemThread | null {
    const row = this.db.get<ProblemRow>('SELECT * FROM cg_problem_threads WHERE command_id = ?', commandId);
    return row === undefined ? null : decode(this.db, row);
  }

  findByGoal(userId: string, evidenceSpanId: string): ProblemThread | null {
    const row = this.db.get<ProblemRow>(
      'SELECT * FROM cg_problem_threads WHERE user_id = ? AND goal_evidence_span_id = ? ORDER BY created_at_ms,problem_id LIMIT 1',
      userId,
      evidenceSpanId,
    );
    return row === undefined ? null : decode(this.db, row);
  }

  find(problemId: string, userId: string): ProblemThread | null {
    const row = this.db.get<ProblemRow>('SELECT * FROM cg_problem_threads WHERE problem_id = ? AND user_id = ?', problemId, userId);
    return row === undefined ? null : decode(this.db, row);
  }

  list(userId: string, after: { updatedAtMs: number; problemId: string } | null, limit: number): readonly ProblemThread[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 101) throw new Error('PROBLEM_PAGE_INVALID');
    const rows =
      after === null
        ? this.db.all<ProblemRow>('SELECT * FROM cg_problem_threads WHERE user_id = ? ORDER BY updated_at_ms DESC, problem_id DESC LIMIT ?', userId, limit)
        : this.db.all<ProblemRow>(
            `SELECT * FROM cg_problem_threads WHERE user_id = ? AND
             (updated_at_ms < ? OR (updated_at_ms = ? AND problem_id < ?))
           ORDER BY updated_at_ms DESC, problem_id DESC LIMIT ?`,
            userId,
            after.updatedAtMs,
            after.updatedAtMs,
            after.problemId,
            limit,
          );
    return rows.map((row) => decode(this.db, row));
  }

  sourceRefs(problemId: string): readonly (ProblemSourceRef & { sourceGeneration: number })[] {
    return this.db
      .all<{
        source_id: string;
        source_revision_id: string;
        evidence_span_id: string;
        source_generation: number;
      }>(
        'SELECT source_id, source_revision_id, evidence_span_id, source_generation FROM cg_problem_source_refs WHERE problem_id = ? ORDER BY ordinal',
        problemId,
      )
      .map((row) => ({
        sourceId: row.source_id,
        sourceRevisionId: row.source_revision_id,
        evidenceSpanId: row.evidence_span_id,
        sourceGeneration: row.source_generation,
      }));
  }

  create(input: {
    userId: string;
    commandId: string;
    question: string;
    problemClass?: ProblemThread['problemClass'];
    goal: ProblemSourceRef;
    sourceRefs: readonly (ProblemSourceRef & { sourceGeneration: number })[];
    nowMs: number;
  }): ProblemThread {
    const problemId = randomUUID();
    this.db.run(
      `INSERT INTO cg_problem_threads (
         problem_id, user_id, command_id, question, goal_source_id,
         goal_source_revision_id, goal_evidence_span_id, revision, status,
         created_at_ms, updated_at_ms, problem_class, change_seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'OPEN', ?, ?, ?, (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads))`,
      problemId,
      input.userId,
      input.commandId,
      input.question,
      input.goal.sourceId,
      input.goal.sourceRevisionId,
      input.goal.evidenceSpanId,
      input.nowMs,
      input.nowMs,
      input.problemClass ?? 'GENERAL',
    );
    input.sourceRefs.forEach((ref, ordinal) => {
      this.db.run(
        `INSERT INTO cg_problem_source_refs (
         problem_id, source_id, source_revision_id, evidence_span_id, source_generation, ordinal
       ) VALUES (?, ?, ?, ?, ?, ?)`,
        problemId,
        ref.sourceId,
        ref.sourceRevisionId,
        ref.evidenceSpanId,
        ref.sourceGeneration,
        ordinal,
      );
    });
    this.publish(problemId, input.nowMs);
    return this.find(problemId, input.userId)!;
  }
  readonly participantName = 'COGNITION_PROBLEMS';

  applySourceDeletion(operation: { readonly sourceId: string }): boolean {
    const nowMs = Date.now();
    return this.db.transaction(() => {
      const changed = new Set<string>();
      const associationsDone = invalidateProblemAssociations(this.db, operation.sourceId, nowMs, changed);
      const goals = this.db.all<{ problem_id: string }>(
        'SELECT problem_id FROM cg_problem_threads WHERE goal_source_id = ? ORDER BY problem_id LIMIT 25',
        operation.sourceId,
      );
      for (const goal of goals) {
        this.db.run(
          `UPDATE cg_problem_threads SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads), question = NULL,
  goal_source_id = NULL, goal_source_revision_id = NULL,
          goal_evidence_span_id = NULL, status = 'CLOSED' WHERE problem_id = ?`,
          goal.problem_id,
        );
        changed.add(goal.problem_id);
      }
      const refs = this.db.all<{ problem_id: string; ordinal: number }>(
        'SELECT problem_id, ordinal FROM cg_problem_source_refs WHERE source_id = ? ORDER BY problem_id, ordinal LIMIT 25',
        operation.sourceId,
      );
      for (const ref of refs) {
        this.db.run('DELETE FROM cg_problem_source_refs WHERE problem_id = ? AND ordinal = ?', ref.problem_id, ref.ordinal);
        changed.add(ref.problem_id);
      }
      const outcomes = this.db.all<{ command_id: string; problem_id: string; episode_id: string }>(
        `SELECT command_id, problem_id, episode_id FROM cg_problem_outcomes
         WHERE outcome_state <> 'UNKNOWN' AND evidence_source_revision_id IN (SELECT source_revision_id FROM se_source_revisions WHERE source_id = ?)
         ORDER BY command_id LIMIT 25`,
        operation.sourceId,
      );
      for (const outcome of outcomes) {
        this.db.run("UPDATE cg_problem_outcomes SET outcome_state = 'UNKNOWN' WHERE command_id = ?", outcome.command_id);
        const owner = this.db.get<{ problem_id: string }>('SELECT problem_id FROM cg_problem_episodes WHERE episode_id = ?', outcome.episode_id);
        if (owner === undefined) continue;
        const latest = this.outcomeForEpisode(outcome.episode_id);
        this.db.run(
          'UPDATE cg_problem_episodes SET revision = revision + 1, outcome_state = ?, observability = ?, updated_at_ms = ? WHERE episode_id = ?',
          latest,
          latest === 'UNKNOWN' ? 'UNKNOWN' : 'OBSERVED',
          nowMs,
          outcome.episode_id,
        );
        this.db.run(
          `UPDATE cg_problem_threads SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads), status = CASE WHEN status =
  'RESOLVED' AND latest_episode_id = ? AND ? <> 'SATISFIED' THEN 'OPEN'
           ELSE status END WHERE problem_id = ?`,
          outcome.episode_id,
          latest,
          owner.problem_id,
        );
        changed.add(owner.problem_id);
      }
      const affectedRevisions = `SELECT source_revision_id FROM se_capability_output_receipts AS output WHERE output.source_id = ?
        OR EXISTS (SELECT 1 FROM json_each(output.input_refs_json) AS ref WHERE json_extract(ref.value, '$.sourceId') = ?)`;
      const episodes = this.db.all<{ episode_id: string; problem_id: string }>(
        `SELECT episode_id, problem_id FROM cg_problem_episodes WHERE output_source_revision_id IN (${affectedRevisions})
         OR (origin_kind = 'HISTORY_EVIDENCE' AND EXISTS (SELECT 1 FROM json_each(history_origin_json,'$.exactRange') AS ref
           WHERE json_extract(ref.value,'$.sourceId') = ?)) ORDER BY episode_id LIMIT 25`,
        operation.sourceId,
        operation.sourceId,
        operation.sourceId,
      );
      for (const episode of episodes) {
        this.db.run(
          `UPDATE cg_problem_episodes SET revision = revision + 1, output_source_revision_id = NULL, history_origin_json = NULL,
           outcome_state = 'UNKNOWN', observability = 'UNKNOWN',
           updated_at_ms = ? WHERE episode_id = ?`,
          nowMs,
          episode.episode_id,
        );
        this.db.run(
          `UPDATE cg_problem_threads SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads), status = 'OPEN' WHERE
  problem_id = ? AND latest_episode_id = ? AND status = 'RESOLVED'`,
          episode.problem_id,
          episode.episode_id,
        );
        changed.add(episode.problem_id);
      }
      const requests = this.db.all<{ request_ref: string; problem_id: string; state: 'OPEN' | 'ANSWERED' }>(
        `SELECT request_ref, problem_id, state FROM cg_problem_observation_requests
        WHERE state <> 'INVALIDATED' AND source_revision_id IN (${affectedRevisions}) ORDER BY request_ref LIMIT 25`,
        operation.sourceId,
        operation.sourceId,
      );
      for (const request of requests) {
        this.db.run("UPDATE cg_problem_observation_requests SET state = 'INVALIDATED', updated_at_ms = ? WHERE request_ref = ?", nowMs, request.request_ref);
        if (request.state !== 'OPEN') continue;
        this.db.run(
          `UPDATE cg_problem_threads SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads), status = 'OPEN' WHERE
  problem_id = ? AND status = 'WAITING_EVIDENCE'`,
          request.problem_id,
        );
        changed.add(request.problem_id);
      }
      for (const problemId of changed) {
        this.db.run(
          `UPDATE cg_problem_threads SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads), revision = revision + 1,
  updated_at_ms = ? WHERE problem_id = ?`,
          nowMs,
          problemId,
        );
        this.publish(problemId, nowMs);
      }
      return associationsDone && [goals, refs, outcomes, episodes, requests].every((batch) => batch.length < 25);
    });
  }

  invalidateObservation(executionId: string, nowMs: number): void {
    const request = this.db.get<{ problem_id: string }>(
      `SELECT problem_id FROM cg_problem_observation_requests WHERE execution_id = ? AND state = 'OPEN'`,
      executionId,
    );
    if (request !== undefined) {
      this.db.run(
        `UPDATE cg_problem_threads SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads),
        status = 'OPEN', revision = revision + 1, updated_at_ms = ? WHERE problem_id = ? AND status = 'WAITING_EVIDENCE'`,
        nowMs,
        request.problem_id,
      );
      this.publish(request.problem_id, nowMs);
    }
    this.db.run(
      `UPDATE cg_problem_observation_requests SET state = 'INVALIDATED', updated_at_ms = ? WHERE execution_id = ? AND state = 'OPEN'`,
      nowMs,
      executionId,
    );
  }

  observationRequest(requestRef: string) {
    return (
      this.db.get<{ problem_id: string; execution_id: string; state: string; source_revision_id: string }>(
        'SELECT * FROM cg_problem_observation_requests WHERE request_ref = ?',
        requestRef,
      ) ?? null
    );
  }

  answerObservation(problemId: string, requestRef: string, expectedRevision: number, nowMs: number): void {
    const changed = this.db.run(
      `UPDATE cg_problem_threads SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads), status = 'OPEN', revision =
  revision + 1, updated_at_ms = ?
      WHERE problem_id = ? AND status = 'WAITING_EVIDENCE' AND revision = ?`,
      nowMs,
      problemId,
      expectedRevision,
    ).changes;
    if (changed !== 1) throw new Error('CAPABILITY_PROBLEM_REVISION_CONFLICT');
    const requestChanged = this.db.run(
      `UPDATE cg_problem_observation_requests SET state = 'ANSWERED', updated_at_ms = ?
      WHERE request_ref = ? AND problem_id = ? AND state = 'OPEN'`,
      nowMs,
      requestRef,
      problemId,
    ).changes;
    if (requestChanged !== 1) throw new Error('CAPABILITY_OBSERVATION_BINDING_INVALID');
    this.publish(problemId, nowMs);
  }

  private outcomeForEpisode(episodeId: string): 'SATISFIED' | 'UNSATISFIED' | 'UNKNOWN' {
    const row = this.db.get<{ outcome_state: 'SATISFIED' | 'UNSATISFIED' | 'UNKNOWN'; evidence_source_revision_id: string; evidence_span_id: string }>(
      `SELECT outcome_state, evidence_source_revision_id, evidence_span_id FROM cg_problem_outcomes
       WHERE episode_id = ? AND problem_id = (SELECT problem_id FROM cg_problem_episodes WHERE episode_id = ?)
       AND association_command_id IS (SELECT association_command_id FROM cg_problem_episodes WHERE episode_id = ?) ORDER BY
       accepted_revision DESC LIMIT 1`,
      episodeId,
      episodeId,
      episodeId,
    );
    return row !== undefined && sourceExactRefAvailable(this.db, { sourceRevisionId: row.evidence_source_revision_id, evidenceSpanId: row.evidence_span_id })
      ? row.outcome_state
      : 'UNKNOWN';
  }

  episode(episodeId: string, problemId: string) {
    if (!problemAssociationCurrent(this.db, episodeId)) return null;
    return (
      this.db.get<{
        episode_id: string;
        problem_id: string;
        execution_id: string | null;
        outcome_state: 'SATISFIED' | 'UNSATISFIED' | 'UNKNOWN';
        output_source_revision_id: string | null;
      }>('SELECT * FROM cg_problem_episodes WHERE episode_id = ? AND problem_id = ?', episodeId, problemId) ?? null
    );
  }

  reviewCandidates(userId: string) {
    return this.db.all<{
      problem_id: string;
      episode_id: string;
      execution_id: string;
      goal_evidence_span_id: string;
      goal_source_revision_id: string;
      prior_answer_ref: string | null;
      prior_intent_json: string | null;
      goal: string;
    }>(
      `SELECT problem.problem_id, episode.episode_id, episode.execution_id,
        problem.goal_evidence_span_id, problem.goal_source_revision_id, problem.question AS goal,
        initial.answer_evidence_span_id AS prior_answer_ref, initial.question_intent_json AS prior_intent_json
      FROM cg_problem_threads AS problem
      JOIN cg_problem_episodes AS episode ON episode.episode_id = problem.latest_episode_id
      JOIN ac_executions AS execution ON execution.execution_id = episode.execution_id
      LEFT JOIN cg_judgment_review_opportunities AS initial ON initial.episode_id = episode.episode_id AND initial.target_kind = 'EPISODE'
      WHERE problem.user_id = ? AND problem.status = 'OPEN' AND episode.outcome_state = 'UNKNOWN'
        AND execution.state = 'SUCCEEDED' AND execution.purpose = 'TASK'
        AND (initial.opportunity_id IS NULL OR (initial.state = 'COMPLETED' AND initial.answer_evidence_span_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM cg_judgment_review_opportunities AS followup
            WHERE followup.episode_id = episode.episode_id AND followup.target_kind = 'EXECUTION')))
      ORDER BY episode.updated_at_ms, episode.episode_id LIMIT 32`,
      userId,
    );
  }

  episodeForExecution(executionId: string) {
    return this.db.get<{ episode_id: string }>('SELECT episode_id FROM cg_problem_episodes WHERE execution_id = ?', executionId) ?? null;
  }

  outcome(commandId: string) {
    return (
      this.db.get<{ command_id: string; problem_id: string; episode_id: string; execution_id: string; outcome_state: 'SATISFIED' | 'UNSATISFIED' | 'UNKNOWN' }>(
        'SELECT * FROM cg_problem_outcomes WHERE command_id = ?',
        commandId,
      ) ?? null
    );
  }

  recordOutcome(input: {
    commandId: string;
    problemId: string;
    episodeId: string;
    executionId: string | null;
    expectedProblemRevision: number;
    outcomeState: 'SATISFIED' | 'UNSATISFIED' | 'UNKNOWN';
    evidence: ProblemSourceRef;
    nowMs: number;
  }): void {
    this.db.run(
      `INSERT INTO cg_problem_outcomes (command_id, problem_id, episode_id, execution_id, outcome_state,
      evidence_source_revision_id, evidence_span_id, accepted_revision, created_at_ms, association_command_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT association_command_id FROM cg_problem_episodes WHERE episode_id = ?))`,
      input.commandId,
      input.problemId,
      input.episodeId,
      input.executionId,
      input.outcomeState,
      input.evidence.sourceRevisionId,
      input.evidence.evidenceSpanId,
      input.expectedProblemRevision + 1,
      input.nowMs,
      input.episodeId,
    );
    this.db.run(
      'UPDATE cg_problem_episodes SET revision = revision + 1, outcome_state = ?, observability = ?, updated_at_ms = ? WHERE episode_id = ?',
      input.outcomeState,
      input.outcomeState === 'UNKNOWN' ? 'UNKNOWN' : 'OBSERVED',
      input.nowMs,
      input.episodeId,
    );
    const changed = this.db.run(
      `UPDATE cg_problem_threads SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads), status = CASE WHEN
  latest_episode_id = ? AND status IN ('OPEN','RESOLVED','PAUSED')
      AND NOT EXISTS (SELECT 1 FROM ac_executions WHERE problem_id = cg_problem_threads.problem_id AND state IN
      ('ACCEPTED','RUNNING','WAITING_OBSERVATION','INTERRUPTED_UNKNOWN'))
      THEN ? ELSE status END, revision = revision + 1, updated_at_ms = ?
      WHERE problem_id = ? AND revision = ?`,
      input.episodeId,
      input.outcomeState === 'SATISFIED' ? 'RESOLVED' : 'OPEN',
      input.nowMs,
      input.problemId,
      input.expectedProblemRevision,
    ).changes;
    if (changed !== 1) throw new Error('CAPABILITY_PROBLEM_REVISION_CONFLICT');
    this.publish(input.problemId, input.nowMs);
  }

  requestObservation(input: { problemId: string; executionId: string; requestRef: string; sourceRevisionId: string; nowMs: number }): void {
    this.db.run(
      `INSERT INTO cg_problem_observation_requests (request_ref, problem_id, execution_id, source_revision_id, state, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, 'OPEN', ?, ?)`,
      input.requestRef,
      input.problemId,
      input.executionId,
      input.sourceRevisionId,
      input.nowMs,
      input.nowMs,
    );
    this.db.run(
      `UPDATE cg_problem_threads SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads), status =
  'WAITING_EVIDENCE', revision = revision + 1, updated_at_ms = ? WHERE problem_id = ?`,
      input.nowMs,
      input.problemId,
    );
    this.publish(input.problemId, input.nowMs);
  }

  acceptHistoricalEpisode(input: {
    problemId: string;
    expectedProblemRevision: number;
    originKey: string;
    origin: unknown;
    outputSourceRevisionId: string;
    nowMs: number;
  }): string {
    const episodeId = randomUUID(),
      origin = canonicalJsonScj1(input.origin);
    this.db.run(
      `INSERT INTO cg_problem_episodes (episode_id,problem_id,origin_kind,origin_key,input_cut_digest,
       execution_id,independence_group,output_source_revision_id,history_origin_json,created_at_ms,updated_at_ms)
       VALUES (?,?,'HISTORY_EVIDENCE',?,?,NULL,?,?,?,?,?)`,
      episodeId,
      input.problemId,
      input.originKey,
      createHash('sha256').update(origin).digest('hex'),
      input.problemId,
      input.outputSourceRevisionId,
      origin,
      input.nowMs,
      input.nowMs,
    );
    if (
      this.db.run(
        `UPDATE cg_problem_threads SET latest_episode_id = ?,revision = revision+1,updated_at_ms = ?,
       change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads)
       WHERE problem_id = ? AND revision = ? AND latest_episode_id IS NULL`,
        episodeId,
        input.nowMs,
        input.problemId,
        input.expectedProblemRevision,
      ).changes !== 1
    )
      throw new Error('CAPABILITY_PROBLEM_REVISION_CONFLICT');
    this.publish(input.problemId, input.nowMs);
    return episodeId;
  }

  acceptEpisode(input: {
    origin?: { readonly runId: string; readonly originKey: string };
    problemId: string;
    expectedProblemRevision: number;
    executionId: string;
    inputCutDigest: string;
    nowMs: number;
  }): string {
    const episodeId = randomUUID();
    this.db.run(
      `INSERT INTO cg_problem_episodes (episode_id, problem_id, origin_kind, origin_key, input_cut_digest,
      execution_id, independence_group, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      episodeId,
      input.problemId,
      input.origin === undefined ? 'WORKSHOP' : 'AGENT_TURN',
      input.origin?.originKey ?? input.executionId,
      input.inputCutDigest,
      input.executionId,
      input.problemId,
      input.nowMs,
      input.nowMs,
    );
    const changed = this.db.run(
      `UPDATE cg_problem_threads SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads), latest_episode_id = ?,
  status = 'OPEN', revision = revision + 1, updated_at_ms = ?
      WHERE problem_id = ? AND revision = ?`,
      episodeId,
      input.nowMs,
      input.problemId,
      input.expectedProblemRevision,
    ).changes;
    if (changed !== 1) throw new Error('CAPABILITY_PROBLEM_REVISION_CONFLICT');
    this.publish(input.problemId, input.nowMs);
    return episodeId;
  }

  commitEpisodeResult(input: { problemId: string; executionId: string; inputCutDigest: string; outputSourceRevisionId: string; nowMs: number }): string {
    const episode = this.db.get<{ episode_id: string }>(
      'SELECT episode_id FROM cg_problem_episodes WHERE problem_id = ? AND execution_id = ? AND input_cut_digest = ?',
      input.problemId,
      input.executionId,
      input.inputCutDigest,
    );
    if (episode === undefined) throw new Error('CAPABILITY_EPISODE_BINDING_INVALID');
    this.db.run(
      'UPDATE cg_problem_episodes SET revision = revision + 1, output_source_revision_id = ?, updated_at_ms = ? WHERE episode_id = ?',
      input.outputSourceRevisionId,
      input.nowMs,
      episode.episode_id,
    );
    const changed = this.db.run(
      `UPDATE cg_problem_threads SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM cg_problem_threads), status = 'OPEN', revision =
  revision + 1, updated_at_ms = ?
      WHERE problem_id = ? AND latest_episode_id = ?`,
      input.nowMs,
      input.problemId,
      episode.episode_id,
    ).changes;
    if (changed !== 1) throw new Error('CAPABILITY_EPISODE_BINDING_INVALID');
    this.publish(input.problemId, input.nowMs);
    return episode.episode_id;
  }
}
