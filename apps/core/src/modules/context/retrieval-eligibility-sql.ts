/** Canonical predicate shared by initial selection and Context final recheck.
 * Callers must bind evaluated-at twice, in effective-from then expiry order.
 * `exception` must be joined only for an Agent-delivery consumer. */
export function retrievalEligibilityPredicate(deliveryScoped: boolean): string {
  return `
    cognition.current_revision_id = revision.cognitive_revision_id
    AND cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
    ${deliveryScoped ? "AND COALESCE(exception.decision, 'INHERIT') != 'DENY'" : ''}
    AND EXISTS (
      SELECT 1 FROM json_each(revision.allowed_influence_json) WHERE value = 'RETRIEVAL'
    )
    AND (revision.temporal_validity NOT IN ('EFFECTIVE_FROM', 'EFFECTIVE_DURING')
         OR revision.effective_from_ms <= ?)
    AND (revision.temporal_validity NOT IN ('EXPIRES_AT', 'EFFECTIVE_DURING')
         OR revision.expires_at_ms > ?)`;
}
