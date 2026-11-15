import { createHash, randomUUID } from 'node:crypto';
import type { BehaviorPolicyBundle } from '../../modules/evolution/behavior-policy.js';
import { behaviorPolicyDigest } from '../../modules/evolution/behavior-policy.js';
import type { DeliveryFeedbackFact } from '../../modules/evolution/decision-support-delivery.js';
import type { EvolutionDependency } from '../../modules/evolution/evolution-persistence-contract.js';
import { SqliteEvolutionRepositoryRoute } from './evolution-repository-route.js';
import { currentJudgmentReference, judgmentFeedbackTime } from './judgment-feedback-sql.js';

export class SqliteEvolutionRepositoryDecisionSupport extends SqliteEvolutionRepositoryRoute {
  pendingDecisionSupportEvaluation(programmeId: string, nowMs: number) {
    return (
      this.db.get<{ evaluationId: string; state: 'INSUFFICIENT' | 'PASS' }>(
        `SELECT evaluation.evaluation_id AS evaluationId, evaluation.state
       FROM ev_evaluations AS evaluation
       JOIN ev_policy_state AS policy ON policy.slot_kind = 'BEHAVIOR_POLICY' AND policy.slot_id = 'default' AND policy.programme_id =
         evaluation.programme_id
       JOIN sl_schema_metadata AS schema ON schema.metadata_id = 1
       WHERE evaluation.programme_id = ? AND evaluation.target = 'DECISION_SUPPORT_DELIVERY_V1'
         AND evaluation.state IN ('INSUFFICIENT', 'PASS') AND evaluation.valid_until_ms > ?
         AND evaluation.restore_epoch = schema.restore_epoch
         AND json_extract(evaluation.activation_precondition_json, '$.policyRevision') = policy.revision
         AND json_extract(evaluation.activation_precondition_json, '$.candidateId') IS policy.active_candidate_id
         AND json_extract(evaluation.activation_precondition_json, '$.evaluationId') IS policy.active_evaluation_id
       ORDER BY evaluation.created_at_ms DESC, evaluation.evaluation_id DESC LIMIT 1`,
        programmeId,
        nowMs,
      ) ?? null
    );
  }

  decisionSupportFeedbackFacts(userId: string, nowMs: number) {
    return this.db.all<
      DeliveryFeedbackFact & {
        sourceId: string;
        sourceRevisionId: string;
        runId: string;
        agentRegistrationId: string;
        packId: string;
        packExpiresAtMs: number;
      }
    >(
      `SELECT attribution.attribution_id AS attributionId, attribution.session_key AS sessionKey,
              attribution.standard_revision_id AS standardRevisionId, cognition.cognition_id AS standardCognitionId,
              attribution.signal_id AS signalId,
              signal.kind, attribution.policy_evaluation_id AS policyEvaluationId,
              attribution.feedback_at_ms AS feedbackAtMs, source.source_id AS sourceId,
              revision.source_revision_id AS sourceRevisionId, attribution.run_id AS runId,
              run.agent_registration_id AS agentRegistrationId,
              attribution.pack_id AS packId, pack.expires_at_ms AS packExpiresAtMs
       FROM ev_decision_support_attributions AS attribution
       JOIN cg_judgment_signals AS signal ON signal.signal_id = attribution.signal_id
       JOIN cg_user_reference_facts AS reference ON reference.reference_id = attribution.reference_id
       JOIN se_evidence_spans AS span ON span.evidence_span_id = reference.user_evidence_span_id
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id AND evidence.role = 'USER'
       JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
       JOIN se_sources AS source ON source.source_id = revision.source_id AND source.lifecycle_state = 'ACTIVE'
       JOIN ct_context_packs AS pack ON pack.pack_id = attribution.pack_id
       JOIN ar_run_coordination_records AS run ON run.run_id = attribution.run_id
       JOIN cg_cognitions AS cognition ON cognition.current_revision_id = attribution.standard_revision_id AND cognition.lifecycle_state = 'ACTIVE'
       WHERE source.user_id = ? AND attribution.consumed_for_upward_authorization_id IS NULL AND pack.expires_at_ms > ?
         AND ${currentJudgmentReference('reference')}
         AND NOT EXISTS (
           SELECT 1 FROM cg_user_reference_facts AS prior_reference
           JOIN ev_decision_support_attributions AS consumed ON consumed.reference_id = prior_reference.reference_id
           WHERE prior_reference.user_evidence_span_id = reference.user_evidence_span_id
             AND prior_reference.target_revision_id = reference.target_revision_id
             AND consumed.consumed_for_upward_authorization_id IS NOT NULL
         )
       ORDER BY attribution.feedback_at_ms, attribution.attribution_id LIMIT 100`,
      userId,
      nowMs,
    );
  }

  decisionSupportTraining(evaluationId: string): readonly DeliveryFeedbackFact[] | null {
    const facts = this.db.all<DeliveryFeedbackFact & { currentInterpretation: number }>(
      `SELECT attribution.attribution_id AS attributionId, attribution.session_key AS sessionKey,
              attribution.standard_revision_id AS standardRevisionId, cognition.cognition_id AS standardCognitionId,
              attribution.signal_id AS signalId, signal.kind,
              attribution.policy_evaluation_id AS policyEvaluationId, attribution.feedback_at_ms AS feedbackAtMs,
              (${currentJudgmentReference('reference')}) AS currentInterpretation
       FROM ev_evaluation_units AS unit
       JOIN ev_decision_support_attributions AS attribution ON attribution.attribution_id = unit.unit_id
       JOIN cg_judgment_signals AS signal ON signal.signal_id = attribution.signal_id
       JOIN cg_user_reference_facts AS reference ON reference.reference_id = signal.reference_id
       JOIN cg_revisions AS revision ON revision.cognitive_revision_id = attribution.standard_revision_id
       JOIN cg_cognitions AS cognition ON cognition.cognition_id = revision.cognition_id
       WHERE unit.evaluation_id = ? AND unit.split = 'TRAINING'
       ORDER BY unit.ordinal`,
      evaluationId,
    );
    // Never turn the frozen training set into a smaller passing denominator after correction.
    return facts.some((fact) => fact.currentInterpretation !== 1) ? null : facts;
  }

  freezeDecisionSupportCandidate(input: {
    readonly programmeId: string;
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
    readonly contextQaEvaluationId: string | null;
    readonly bundle: BehaviorPolicyBundle;
    readonly training: readonly DeliveryFeedbackFact[];
    readonly dependencies: readonly EvolutionDependency[];
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
  }): void {
    if (input.training.length < 3 || input.training.length > 99 || input.dependencies.length > 1_000) throw new Error('DECISION_SUPPORT_TRAINING_INVALID');
    this.reserveEvaluationSlot();
    const digest = behaviorPolicyDigest(input.bundle);
    this.db.run(
      `INSERT INTO ev_candidates (
         candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest,
         training_evaluation_id, prediction_json, rationale_code, binding_json, producer_version,
         created_at_ms, proposal_expires_at_ms
       ) VALUES (?, ?, ?, 'DECISION_SUPPORT_DELIVERY_V1', ?, ?, ?, '{"state":"NOT_ESTIMATED"}',
                 'EXPLICIT_DELIVERY_FEEDBACK', '{}', 'DECISION_SUPPORT_V1', ?, ?)`,
      input.candidateId,
      input.programmeId,
      input.baselineCandidateId,
      JSON.stringify(input.bundle),
      digest,
      input.evaluationId,
      input.nowMs,
      input.validUntilMs,
    );
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, result_json, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'OFFLINE', 'NEW_CANDIDATE', 'DECISION_SUPPORT_DELIVERY_V1', ?, ?,
                 'INSUFFICIENT', '{"reasonCode":"INSUFFICIENT_HOLDOUT"}', 'DECISION_SUPPORT_V1', ?, ?, ?, ?, '{}', ?, ?)`,
      input.evaluationId,
      input.programmeId,
      input.candidateId,
      input.baselineCandidateId,
      input.validUntilMs,
      input.restoreEpoch,
      JSON.stringify({ candidateId: input.baselineCandidateId, evaluationId: input.baselineEvaluationId, policyRevision: input.baselinePolicyRevision }),
      JSON.stringify({ contextQaEvaluationId: input.contextQaEvaluationId }),
      input.nowMs,
      input.nowMs,
    );
    for (const [ordinal, fact] of input.training.entries())
      this.db.run(
        `INSERT INTO ev_evaluation_units (evaluation_id, ordinal, unit_id, group_id, split, refs_json, candidate_result_json)
         VALUES (?, ?, ?, ?, 'TRAINING', ?, '{"state":"EXPLICIT_POSITIVE"}')`,
        input.evaluationId,
        ordinal,
        fact.attributionId,
        fact.sessionKey,
        JSON.stringify({ consumer: 'DECISION_SUPPORT_DELIVERY_V1', signalId: fact.signalId }),
      );
    for (const dependency of input.dependencies)
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
         VALUES (?, ?, ?, ?, ?)`,
        input.evaluationId,
        dependency.owner,
        dependency.refKind,
        dependency.refId,
        dependency.refGeneration,
      );
    if (input.baselineEvaluationId !== null)
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
         SELECT ?, owner, ref_kind, ref_id, ref_generation FROM ev_dependencies
         WHERE evaluation_id = ? AND NOT (owner = 'CT' AND ref_kind = 'PACK')`,
        input.evaluationId,
        input.baselineEvaluationId,
      );
    this.advanceCommandGeneration(input.programmeId);
  }

  passDecisionSupportHoldout(input: {
    readonly evaluationId: string;
    readonly attributionId: string;
    readonly sessionKey: string;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly runId: string;
    readonly packId: string;
    readonly packExpiresAtMs: number;
    readonly standardCognitionId: string;
    readonly standardRevisionId: string;
    readonly permissionId: string;
    readonly permissionGeneration: number;
    readonly nowMs: number;
  }): boolean {
    const row = this.db.get<{ programme_id: string; state: string; count: number }>(
      `SELECT evaluation.programme_id, evaluation.state, COUNT(unit.unit_id) AS count
       FROM ev_evaluations AS evaluation JOIN ev_evaluation_units AS unit ON unit.evaluation_id = evaluation.evaluation_id
       WHERE evaluation.evaluation_id = ? AND unit.split = 'TRAINING'`,
      input.evaluationId,
    );
    if (row === undefined || row.state !== 'INSUFFICIENT' || row.count < 3) return false;
    const changed = this.db.run(
      `UPDATE ev_evaluations SET state = 'PASS', result_json = ?, revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = ? AND state = 'INSUFFICIENT' AND valid_until_ms > ?`,
      JSON.stringify({ reasonCode: 'INDEPENDENT_HOLDOUT_PASS', training: row.count, holdout: 1 }),
      input.nowMs,
      input.evaluationId,
      input.nowMs,
    );
    if (changed.changes !== 1) return false;
    this.db.run(
      `INSERT INTO ev_evaluation_units (evaluation_id, ordinal, unit_id, group_id, split, refs_json, candidate_result_json)
       VALUES (?, ?, ?, ?, 'VERIFICATION', ?, '{"state":"EXPLICIT_POSITIVE"}')`,
      input.evaluationId,
      row.count,
      input.attributionId,
      input.sessionKey,
      JSON.stringify({ consumer: 'DECISION_SUPPORT_DELIVERY_V1' }),
    );
    for (const dependency of [
      ['SE', 'SOURCE', input.sourceId, input.sourceRevisionId],
      ['AR', 'RUN', input.runId, '1'],
      ['CT', 'PACK', input.packId, String(input.packExpiresAtMs)],
      ['CG', 'JUDGMENT_STANDARD', input.standardCognitionId, input.standardRevisionId],
      ['DL', 'GRANT', input.permissionId, String(input.permissionGeneration)],
    ])
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation) VALUES (?, ?, ?, ?, ?)`,
        input.evaluationId,
        ...dependency,
      );
    this.advanceCommandGeneration(row.programme_id);
    return true;
  }

  recordDecisionSupportAttribution(input: {
    readonly packId: string;
    readonly blockId: string;
    readonly runId: string;
    readonly exposureId: string;
    readonly standardRevisionId: string;
    readonly referenceId: string;
    readonly signalId: string;
    readonly policyCandidateId: string | null;
    readonly policyEvaluationId: string | null;
    readonly policyRevision: number;
    readonly bundleDigest: string | null;
    readonly targetDigest: string;
    readonly eligibilitySnapshot: { readonly baseMaturity: 'ESTABLISHED' | 'TENTATIVE'; readonly contested: boolean; readonly reviewDue: boolean };
  }): boolean {
    const run = this.db.get<{
      agent_registration_id: string;
      connector_installation_id: string;
      agent_session_generation: number;
      native_session_id: string;
    }>(
      `SELECT agent_registration_id, connector_installation_id, agent_session_generation, native_session_id FROM ar_run_coordination_records
  WHERE run_id = ?`,
      input.runId,
    );
    if (run === undefined) return false;
    const sessionKey = createHash('sha256')
      .update(JSON.stringify([run.agent_registration_id, run.connector_installation_id, run.agent_session_generation, run.native_session_id]))
      .digest('hex');
    return (
      this.db.run(
        `INSERT OR IGNORE INTO ev_decision_support_attributions (
         attribution_id, pack_id, block_id, run_id, exposure_id, handoff_report_id, render_receipt_pack_id,
         session_key, standard_revision_id, reference_id, signal_id, policy_candidate_id,
         policy_evaluation_id, policy_revision, bundle_digest, target_digest, eligibility_snapshot_json,
         presented_at_ms, feedback_at_ms
       )
       SELECT ?, pack.pack_id, frame.block_id, run.run_id, delivery.exposure_id,
              delivery.handoff_success_report_id, render.pack_id, ?, reference.target_revision_id,
              reference.reference_id, signal.signal_id, ?, ?, ?, ?, ?, ?,
              MIN(COALESCE(render.rendered_at_ms, delivery.handoff_success_at_ms), COALESCE(delivery.handoff_success_at_ms, render.rendered_at_ms)),
              ${judgmentFeedbackTime('reference')}
       FROM ct_context_packs AS pack
       JOIN ct_p5_decision_frames AS frame ON frame.pack_id = pack.pack_id
       JOIN ar_run_coordination_records AS run ON run.run_id = pack.run_id
       JOIN ar_context_delivery_results AS delivery ON delivery.run_id = run.run_id
         AND delivery.context_pack_identity = pack.pack_identity
       LEFT JOIN ct_p5_render_receipts AS render ON render.pack_id = pack.pack_id AND render.block_id = frame.block_id
       JOIN cg_user_reference_facts AS reference ON reference.presentation_pack_id = pack.pack_id
       JOIN cg_judgment_signals AS signal ON signal.reference_id = reference.reference_id
       WHERE pack.pack_id = ? AND frame.block_id = ? AND run.run_id = ? AND delivery.exposure_id = ?
         AND reference.target_revision_id = ? AND reference.reference_id = ? AND signal.signal_id = ?
         AND signal.target_revision_id = reference.target_revision_id
         AND ${currentJudgmentReference('reference')}
         AND (render.pack_id IS NOT NULL OR (delivery.handoff_success_report_id IS NOT NULL AND reference.explicitness = 'DIRECT'))
         AND json_extract(frame.receipt_json, '$.deliveryPolicy.policyRevision') = ?
         AND json_extract(frame.receipt_json, '$.deliveryPolicy.targetDigest') = ?
         AND json_extract(frame.receipt_json, '$.deliveryPolicy.candidateId') IS ?
         AND json_extract(frame.receipt_json, '$.deliveryPolicy.evaluationId') IS ?
         AND json_extract(frame.receipt_json, '$.deliveryPolicy.bundleDigest') IS ?
         AND EXISTS (SELECT 1 FROM json_each(frame.receipt_json, '$.standards') AS standard
           WHERE json_extract(standard.value, '$.revisionId') = reference.target_revision_id
             AND json_extract(standard.value, '$.eligibility') = 'ELIGIBLE')`,
        randomUUID(),
        sessionKey,
        input.policyCandidateId,
        input.policyEvaluationId,
        input.policyRevision,
        input.bundleDigest,
        input.targetDigest,
        JSON.stringify(input.eligibilitySnapshot),
        input.packId,
        input.blockId,
        input.runId,
        input.exposureId,
        input.standardRevisionId,
        input.referenceId,
        input.signalId,
        input.policyRevision,
        input.targetDigest,
        input.policyCandidateId,
        input.policyEvaluationId,
        input.bundleDigest,
      ).changes === 1
    );
  }
}
