/** SQL fragments take only static adapter-owned aliases, never user input. */
export function currentJudgmentReference(reference: string, cutAtMs?: string): string {
  return `${cutAtMs === undefined ? '' : `${reference}.created_at_ms <= ${cutAtMs} AND `}NOT EXISTS (
    SELECT 1 FROM cg_user_reference_facts AS correction
    WHERE correction.user_evidence_span_id = ${reference}.user_evidence_span_id
      AND correction.target_revision_id = ${reference}.target_revision_id
      AND correction.rowid > ${reference}.rowid
      ${cutAtMs === undefined ? '' : `AND correction.created_at_ms <= ${cutAtMs}`}
  )`;
}

/** Correction time is truthful; feedback chronology stays at the first exact reference. */
export function judgmentFeedbackOrder(reference: string): string {
  return `(SELECT min(original.rowid) FROM cg_user_reference_facts AS original
    WHERE original.user_evidence_span_id = ${reference}.user_evidence_span_id
      AND original.target_revision_id = ${reference}.target_revision_id)`;
}

export function judgmentFeedbackTime(reference: string): string {
  return `(SELECT original.created_at_ms FROM cg_user_reference_facts AS original
    WHERE original.user_evidence_span_id = ${reference}.user_evidence_span_id
      AND original.target_revision_id = ${reference}.target_revision_id
    ORDER BY original.rowid LIMIT 1)`;
}
