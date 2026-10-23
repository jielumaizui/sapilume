/** The canonical eligibility decision shared by snapshot capture and final
 * recheck. Callers bind evaluated-at twice, in effective-from then expiry
 * order. `exception` is joined only for an Agent-delivery consumer. The optional
 * eligible result is an internal, parameter-free SQL expression evaluated only
 * after every rejection branch; ordinary relations and rechecks use the default. */
export function retrievalEligibilityDecision(deliveryScoped: boolean, eligibleResultSql = "'ELIGIBLE'"): string {
  return `CASE
    ${deliveryScoped ? "WHEN COALESCE(exception.decision, 'INHERIT') = 'DENY' THEN 'DELIVERY_DENIED'" : ''}
    WHEN NOT EXISTS (
      SELECT 1 FROM json_each(revision.allowed_influence_json) WHERE value = 'RETRIEVAL'
    ) THEN 'INFLUENCE_NOT_RETRIEVAL'
    WHEN revision.temporal_validity IN ('EFFECTIVE_FROM', 'EFFECTIVE_DURING')
      AND revision.effective_from_ms > ? THEN 'NOT_YET_EFFECTIVE'
    WHEN revision.temporal_validity IN ('EXPIRES_AT', 'EFFECTIVE_DURING')
      AND revision.expires_at_ms <= ? THEN 'TEMPORALLY_EXPIRED'
    ELSE ${eligibleResultSql}
  END`;
}

/** Canonical predicate shared by final reads. Current-head/lifecycle remains
 * part of the same owner contract; the decision expression owns all policy
 * rejection precedence so snapshot trace cannot drift from selection. */
export function retrievalEligibilityPredicate(deliveryScoped: boolean): string {
  return `
    cognition.current_revision_id = revision.cognitive_revision_id
    AND cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
    AND (${retrievalEligibilityDecision(deliveryScoped)}) = 'ELIGIBLE'`;
}
