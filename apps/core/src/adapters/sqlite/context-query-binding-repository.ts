import type { ContextQueryBinding } from '../../modules/context/context-query-binding-contract.js';
import { buildTaskQuery } from '../../modules/context/task-query.js';
import { applyTaskQueryInterpretation } from '../../modules/context/task-query-model.js';
import { createHash } from 'node:crypto';
import type { ContextEvaluationInputRef } from '../../modules/context/context-contract.js';
import { RETRIEVAL_TERMS_VERSION } from '../../modules/context/retrieval-terms.js';
import type { SqliteDatabase } from './database.js';

export function bindLiveQuery(
  db: SqliteDatabase,
  input: { runId: string; nativeTurnId: string; taskText: string; currentCwd: string | null },
): ContextQueryBinding {
  const rows = db.all<{
    source_revision_id: string;
    evidence_span_id: string;
    start_utf8_byte: number;
    end_utf8_byte: number;
    cwd_hint: string | null;
    payload: Buffer;
  }>(
    `SELECT link.source_revision_id, link.evidence_span_id,
              span.start_utf8_byte, span.end_utf8_byte, revision.cwd_hint, content.payload
       FROM ar_run_fact_links AS link
       JOIN se_evidence_spans AS span ON span.evidence_span_id = link.evidence_span_id
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id AND evidence.role = 'USER'
       JOIN se_source_revisions AS revision ON revision.source_revision_id = link.source_revision_id
         AND revision.revision_kind = 'USER_PROMPT_SUBMITTED' AND revision.completeness = 'COMPLETE'
       JOIN se_sources AS source ON source.source_id = revision.source_id
         AND source.source_kind = 'AGENT_CONVERSATION' AND source.lifecycle_state = 'ACTIVE'
       JOIN se_content_objects AS content ON content.content_id = revision.content_id
       WHERE link.run_id = ? AND link.native_turn_id = ? AND link.kind = 'SOURCE_TURN'
         AND content.payload IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM dl_deletion_tombstones AS tombstone
           WHERE lower(tombstone.target_type) = 'source' AND tombstone.target_key = source.source_id)
       ORDER BY link.created_at_ms DESC, link.link_id DESC LIMIT 21`,
    input.runId,
    input.nativeTurnId,
  );
  if (rows.length === 0) return { kind: 'UNAVAILABLE', reason: 'SOURCE_NOT_READY' };
  if (rows.length > 20) return { kind: 'UNAVAILABLE', reason: 'AMBIGUOUS_SOURCE' };
  const matches = rows.filter(
    (row) =>
      row.start_utf8_byte >= 0 &&
      row.end_utf8_byte <= row.payload.length &&
      row.payload.subarray(row.start_utf8_byte, row.end_utf8_byte).toString('utf8') === input.taskText,
  );
  if (matches.length === 0) return { kind: 'UNAVAILABLE', reason: 'SOURCE_MISMATCH' };
  if (matches.length > 1) return { kind: 'UNAVAILABLE', reason: 'AMBIGUOUS_SOURCE' };
  const match = matches[0]!;
  if (match.cwd_hint === null || input.currentCwd === null || match.cwd_hint !== input.currentCwd) {
    return { kind: 'UNAVAILABLE', reason: 'CWD_UNAVAILABLE' };
  }
  return {
    kind: 'EXACT_SOURCE',
    sourceRevisionId: match.source_revision_id,
    evidenceSpanId: match.evidence_span_id,
    startUtf8Byte: match.start_utf8_byte,
    endUtf8Byte: match.end_utf8_byte,
    cwdRevisionRef: match.source_revision_id,
    queryTruncated: buildTaskQuery(input.taskText).truncated,
    termsVersion: RETRIEVAL_TERMS_VERSION,
  };
}

export function readEvaluationQuery(db: SqliteDatabase, packId: string, nowMs: number) {
  const frame = db.get<{
    query_binding_json: string;
    metadata_json: string;
    run_id: string;
    exposure_id: string;
    native_turn_id: string;
    agent_registration_id: string;
    context_permission_generation: number;
    evaluated_at_ms: number;
    expires_at_ms: number;
  }>(
    `SELECT frame.query_binding_json, frame.metadata_json, pack.run_id, pack.exposure_id,
              pack.native_turn_id, pack.agent_registration_id, pack.context_permission_generation,
              pack.evaluated_at_ms, pack.expires_at_ms
       FROM ct_context_packs AS pack
       JOIN ct_context_selection_frames AS frame ON frame.pack_id = pack.pack_id
       WHERE pack.consumer_kind = 'AGENT_RUN' AND pack.pack_id = ? AND pack.invalidated_at_ms IS NULL
         AND pack.expires_at_ms > ? AND frame.expires_at_ms > ?`,
    packId,
    nowMs,
    nowMs,
  );
  if (frame === undefined) return null;
  const binding = JSON.parse(frame.query_binding_json) as ContextQueryBinding | null;
  const metadata = JSON.parse(frame.metadata_json) as { maxItems?: number; outputBudgetChars?: number } | null;
  const maxItems = metadata?.maxItems;
  const outputBudgetChars = metadata?.outputBudgetChars;
  if (
    binding?.kind !== 'EXACT_SOURCE' ||
    typeof binding.sourceRevisionId !== 'string' ||
    binding.sourceRevisionId.length === 0 ||
    typeof binding.evidenceSpanId !== 'string' ||
    binding.evidenceSpanId.length === 0 ||
    typeof binding.queryTruncated !== 'boolean' ||
    !Number.isSafeInteger(binding.startUtf8Byte) ||
    !Number.isSafeInteger(binding.endUtf8Byte) ||
    binding.endUtf8Byte <= binding.startUtf8Byte ||
    binding.cwdRevisionRef !== binding.sourceRevisionId ||
    binding.termsVersion !== RETRIEVAL_TERMS_VERSION ||
    typeof maxItems !== 'number' ||
    !Number.isSafeInteger(maxItems) ||
    maxItems < 1 ||
    maxItems > 20 ||
    typeof outputBudgetChars !== 'number' ||
    !Number.isSafeInteger(outputBudgetChars) ||
    outputBudgetChars < 256 ||
    outputBudgetChars > 2200
  )
    return null;
  const source = db.get<{
    source_id: string;
    user_id: string;
    cwd_hint: string | null;
    payload: Buffer;
    start_utf8_byte: number;
    end_utf8_byte: number;
    quote_sha256: string;
  }>(
    `SELECT source.source_id, source.user_id, revision.cwd_hint, content.payload,
              span.start_utf8_byte, span.end_utf8_byte, span.quote_sha256
       FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id AND evidence.role = 'USER'
       JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
         AND revision.revision_kind = 'USER_PROMPT_SUBMITTED' AND revision.completeness = 'COMPLETE'
       JOIN se_sources AS source ON source.source_id = revision.source_id
         AND source.source_kind = 'AGENT_CONVERSATION' AND source.lifecycle_state = 'ACTIVE'
       JOIN se_content_objects AS content ON content.content_id = revision.content_id AND content.payload IS NOT NULL
       WHERE span.evidence_span_id = ? AND revision.source_revision_id = ?
         AND EXISTS (
           SELECT 1 FROM ar_run_fact_links AS link
           WHERE link.run_id = ? AND link.native_turn_id = ? AND link.kind = 'SOURCE_TURN'
             AND link.source_id = source.source_id AND link.source_revision_id = revision.source_revision_id
             AND link.evidence_span_id = span.evidence_span_id
         )
         AND NOT EXISTS (
           SELECT 1 FROM dl_deletion_tombstones AS tombstone
           WHERE lower(tombstone.target_type) = 'source' AND tombstone.target_key = source.source_id
         )`,
    binding.evidenceSpanId,
    binding.sourceRevisionId,
    frame.run_id,
    frame.native_turn_id,
  );
  if (
    source === undefined ||
    source.cwd_hint === null ||
    source.start_utf8_byte !== binding.startUtf8Byte ||
    source.end_utf8_byte !== binding.endUtf8Byte ||
    binding.startUtf8Byte < 0 ||
    binding.endUtf8Byte > source.payload.length
  )
    return null;
  const bytes = source.payload.subarray(binding.startUtf8Byte, binding.endUtf8Byte);
  const taskText = bytes.toString('utf8');
  if (
    !Buffer.from(taskText, 'utf8').equals(bytes) ||
    createHash('sha256').update(bytes).digest('hex') !== source.quote_sha256 ||
    binding.queryTruncated !== buildTaskQuery(taskText).truncated
  )
    return null;
  let taskQuery = buildTaskQuery(taskText);
  if (binding.interpretation !== undefined) {
    try {
      taskQuery = applyTaskQueryInterpretation(taskQuery, binding.interpretation);
    } catch {
      return null;
    }
  }
  return {
    taskText,
    taskQuery,
    cwd: source.cwd_hint,
    sourceId: source.source_id,
    sourceRevisionId: binding.sourceRevisionId,
    runId: frame.run_id,
    exposureId: frame.exposure_id,
    userId: source.user_id,
    agentRegistrationId: frame.agent_registration_id,
    contextPermissionGeneration: frame.context_permission_generation,
    maxItems,
    outputBudgetChars,
    evaluatedAtMs: frame.evaluated_at_ms,
    expiresAtMs: frame.expires_at_ms,
  };
}

export function readControlledEvaluationQuery(db: SqliteDatabase, input: Extract<ContextEvaluationInputRef, { kind: 'CONTROLLED_NEW' }>, nowMs: number) {
  if (input.expiresAtMs <= nowMs || input.maxItems < 1 || input.maxItems > 20 || input.outputBudgetChars < 256 || input.outputBudgetChars > 2200) return null;
  const source = db.get<{
    user_id: string;
    cwd_hint: string | null;
    payload: Buffer;
    start_utf8_byte: number;
    end_utf8_byte: number;
    quote_sha256: string;
    context_permission_generation: number;
  }>(
    `SELECT source.user_id, revision.cwd_hint, content.payload, span.start_utf8_byte, span.end_utf8_byte,
            span.quote_sha256, COALESCE(generation.current_generation, 0) AS context_permission_generation
     FROM se_evidence_spans AS span
     JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id AND evidence.role = 'USER'
     JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
       AND revision.revision_kind = 'USER_PROMPT_SUBMITTED' AND revision.completeness = 'COMPLETE'
     JOIN se_sources AS source ON source.source_id = revision.source_id
       AND source.source_kind = 'AGENT_CONVERSATION' AND source.lifecycle_state = 'ACTIVE'
       AND source.origin_agent_id = ? AND source.native_session_id IS NOT NULL
     JOIN se_content_objects AS content ON content.content_id = revision.content_id AND content.payload IS NOT NULL
     LEFT JOIN dl_data_use_generations AS generation ON generation.use_kind = 'CONTEXT_DELIVERY'
     WHERE span.evidence_span_id = ? AND revision.source_revision_id = ? AND source.source_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM dl_deletion_tombstones AS tombstone
         WHERE lower(tombstone.target_type) = 'source' AND tombstone.target_key = source.source_id
       )`,
    input.agentRegistrationId,
    input.evidenceSpanId,
    input.sourceRevisionId,
    input.sourceId,
  );
  if (source?.cwd_hint === null || source === undefined || source.start_utf8_byte < 0 || source.end_utf8_byte > source.payload.length) return null;
  const bytes = source.payload.subarray(source.start_utf8_byte, source.end_utf8_byte);
  const taskText = bytes.toString('utf8');
  if (!Buffer.from(taskText, 'utf8').equals(bytes) || createHash('sha256').update(bytes).digest('hex') !== source.quote_sha256) return null;
  return {
    taskText,
    cwd: source.cwd_hint,
    sourceId: input.sourceId,
    sourceRevisionId: input.sourceRevisionId,
    userId: source.user_id,
    agentRegistrationId: input.agentRegistrationId,
    contextPermissionGeneration: source.context_permission_generation,
    maxItems: input.maxItems,
    outputBudgetChars: input.outputBudgetChars,
    evaluatedAtMs: nowMs,
    expiresAtMs: input.expiresAtMs,
  };
}
