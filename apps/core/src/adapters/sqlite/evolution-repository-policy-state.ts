import type { EvolutionSlot } from '../../modules/evolution/evolution-slot.js';
import { BEHAVIOR_POLICY_SLOT } from '../../modules/evolution/evolution-slot.js';
import type { EvolutionDependency } from '../../modules/evolution/evolution-persistence-contract.js';
import { BehaviorPolicyBundleSchema, behaviorPolicyDigest } from '../../modules/evolution/behavior-policy.js';
import { SqliteEvolutionRepositoryPolicy } from './evolution-repository-policy.js';

type BehaviorAuthorizationProof = {
  kind: 'USER_APPROVAL' | 'AUTOMATION_ENVELOPE_DERIVATION' | 'AUTONOMY_ENVELOPE_DERIVATION' | null;
  approval_id: string | null;
  target: string | null;
  candidate_target: string;
  matched_approval: number;
  matched_envelope: number;
  autonomy_revision?: number | null;
  autonomy_envelope_digest?: string | null;
};

export class SqliteEvolutionRepositoryPolicyState extends SqliteEvolutionRepositoryPolicy {
  behaviorAuthorization(
    input: {
      readonly authorizationId: string | null;
      readonly approvalId: string | null;
      readonly candidateId: string;
      readonly evaluationId: string;
      readonly payloadDigest: string;
    },
    proof?: BehaviorAuthorizationProof,
  ): 'USER_APPROVAL' | 'AUTOMATION_ENVELOPE_DERIVATION' | 'AUTONOMY_ENVELOPE_DERIVATION' | null {
    if (input.authorizationId !== null) {
      const row =
        proof ??
        this.db.get<BehaviorAuthorizationProof>(
          `SELECT authorization.kind, authorization.approval_id, authorization.target, authorization.autonomy_revision,authorization.autonomy_envelope_digest,
                candidate.target AS candidate_target,
                EXISTS (SELECT 1 FROM uc_behavior_approvals AS approval
                  WHERE approval.approval_id = authorization.approval_id
                    AND approval.candidate_id = authorization.candidate_id
                    AND approval.evaluation_id = authorization.evaluation_id
                    AND approval.payload_digest = authorization.payload_digest) AS matched_approval,
                EXISTS (SELECT 1 FROM uc_decision_support_envelopes AS envelope
                  WHERE envelope.envelope_id = authorization.envelope_id
                    AND envelope.generation = authorization.envelope_generation) AS matched_envelope
         FROM uc_behavior_activation_authorizations AS authorization
         JOIN ev_candidates AS candidate ON candidate.candidate_id = authorization.candidate_id
         JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = authorization.evaluation_id
         WHERE authorization.authorization_id = ? AND authorization.candidate_id = ?
           AND authorization.evaluation_id = ? AND authorization.payload_digest = ?`,
          input.authorizationId,
          input.candidateId,
          input.evaluationId,
          input.payloadDigest,
        );
      if (row === undefined || row.approval_id !== input.approvalId) return null;
      if (row.kind === 'USER_APPROVAL') return row.target === null && row.matched_approval === 1 ? 'USER_APPROVAL' : null;
      if (row.kind === 'AUTONOMY_ENVELOPE_DERIVATION') {
        const policy = this.settings.autonomy.readEffective();
        return proof === undefined &&
          (row.target === 'TASK_CAPABILITY_V1' || row.target === 'LEARNING_METHOD_V1') &&
          row.candidate_target === row.target &&
          row.approval_id === null &&
          row.autonomy_revision != null &&
          row.autonomy_revision <= policy.revision &&
          row.autonomy_envelope_digest?.length === 64 &&
          policy.canUseValidated &&
          policy.envelope?.useQualifiedCapabilities
          ? 'AUTONOMY_ENVELOPE_DERIVATION'
          : null;
      }
      return row.kind === 'AUTOMATION_ENVELOPE_DERIVATION' &&
        row.target === 'DECISION_SUPPORT_DELIVERY_V1' &&
        row.candidate_target === row.target &&
        row.matched_envelope === 1
        ? 'AUTOMATION_ENVELOPE_DERIVATION'
        : null;
    }
    if (input.approvalId === null) return null;
    if (proof !== undefined) return proof.matched_approval === 1 ? 'USER_APPROVAL' : null;
    return this.db.get(
      `SELECT 1 FROM uc_behavior_approvals
       WHERE approval_id = ? AND candidate_id = ? AND evaluation_id = ? AND payload_digest = ?`,
      input.approvalId,
      input.candidateId,
      input.evaluationId,
      input.payloadDigest,
    ) === undefined
      ? null
      : 'USER_APPROVAL';
  }

  hasNudgeLineage(candidateId: string): boolean {
    return (
      this.db.get<{ count: number }>(
        `WITH RECURSIVE lineage(candidate_id, parent_candidate_id, target, depth) AS (
         SELECT candidate_id, parent_candidate_id, target, 0 FROM ev_candidates WHERE candidate_id = ?
         UNION ALL
         SELECT parent.candidate_id, parent.parent_candidate_id, parent.target, lineage.depth + 1
         FROM ev_candidates AS parent JOIN lineage ON parent.candidate_id = lineage.parent_candidate_id
         WHERE lineage.depth < 100
       ) SELECT COUNT(*) AS count FROM lineage WHERE target = 'IMPROVEMENT_NUDGE_V1'`,
        candidateId,
      )?.count !== 0
    );
  }
  captureContextShadowFrame(input: {
    readonly programmeId: string;
    readonly runId: string;
    readonly packId: string;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly dependencies: readonly EvolutionDependency[];
    readonly nowMs: number;
  }): void {
    if (!this.settings.read().canLearn) return;
    const shadow = this.currentShadow(input.programmeId);
    if (shadow === null) return;
    const policy = this.policyState(input.programmeId, BEHAVIOR_POLICY_SLOT);
    if (
      policy.revision !== shadow.baselinePolicyRevision ||
      policy.activeCandidateId !== shadow.baselineCandidateId ||
      policy.activeEvaluationId !== shadow.baselineEvaluationId
    ) {
      this.cancelShadow({ programmeId: input.programmeId, shadowId: shadow.shadowId, reasonCode: 'BASELINE_CHANGED', nowMs: input.nowMs });
      return;
    }
    if (
      input.nowMs >= shadow.endsAtMs ||
      shadow.observedUnitCount >= 50 ||
      input.baselineCandidateId !== shadow.baselineCandidateId ||
      input.baselineEvaluationId !== shadow.baselineEvaluationId
    )
      return;
    const identity = this.shadowEvaluationIdentity(shadow.evaluationId);
    if (identity === null) throw new Error('EVOLUTION_SHADOW_IDENTITY_MISSING');
    const nextStep = identity.remote ? 'SELECT' : 'LOCAL';
    const inserted = this.db.run(
      `INSERT OR IGNORE INTO ev_evaluation_units (
         evaluation_id, ordinal, unit_id, group_id, split, refs_json
       ) VALUES (?, ?, ?, ?, 'VERIFICATION', ?)`,
      shadow.evaluationId,
      shadow.observedUnitCount,
      input.runId,
      input.runId,
      JSON.stringify({ feedbackRefs: [], runIds: [input.runId], packId: input.packId }),
    );
    if (inserted.changes !== 1) return;
    this.db.run(
      `UPDATE ev_observations SET observed_unit_count = observed_unit_count + 1,
         revision = revision + 1 WHERE observation_id = ? AND observed_unit_count < 50`,
      shadow.shadowId,
    );
    this.db.run(
      `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
       VALUES (?, 'AR', 'RUN', ?, '1')`,
      shadow.evaluationId,
      input.runId,
    );
    for (const dependency of input.dependencies) {
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
         VALUES (?, ?, ?, ?, ?)`,
        shadow.evaluationId,
        dependency.owner,
        dependency.refKind,
        dependency.refId,
        dependency.refGeneration,
      );
    }
    this.db.run(
      `INSERT INTO ev_work (work_id, evaluation_id, kind, state, next_step, current_unit_ordinal, next_due_at_ms, created_at_ms)
       VALUES (?, ?, 'EVALUATION', 'PENDING', ?, ?, ?, ?)
       ON CONFLICT (work_id) DO UPDATE SET state = 'PENDING', next_step = excluded.next_step,
         current_unit_ordinal = excluded.current_unit_ordinal, next_due_at_ms = excluded.next_due_at_ms
       WHERE ev_work.state = 'COMPLETED' OR (ev_work.state = 'PENDING' AND ev_work.next_step = 'SETTLE')`,
      `evaluation:${shadow.evaluationId}`,
      shadow.evaluationId,
      nextStep,
      shadow.observedUnitCount,
      input.nowMs,
      input.nowMs,
    );
  }

  policyState(programmeId: string, slot: EvolutionSlot) {
    const row = this.db.get<{
      revision: number;
      state: 'BASELINE' | 'ACTIVE' | 'SUSPENDED';
      active_candidate_id: string | null;
      active_evaluation_id: string | null;
      active_approval_id: string | null;
      active_authorization_id: string | null;
      previous_candidate_id: string | null;
      previous_evaluation_id: string | null;
      previous_approval_id: string | null;
      previous_authorization_id: string | null;
      observation_state: string | null;
      reason_code: string | null;
      updated_at_ms: number;
    }>(
      `SELECT policy.*,
              (SELECT observation.state FROM ev_observations AS observation
               WHERE observation.evaluation_id = policy.active_evaluation_id
               ORDER BY observation.started_at_ms DESC LIMIT 1) AS observation_state
         FROM ev_policy_state AS policy WHERE policy.programme_id = ? AND policy.slot_kind = ? AND policy.slot_id = ?`,
      programmeId,
      slot.kind,
      slot.id,
    );
    if (row === undefined) throw new Error('EVOLUTION_POLICY_STATE_MISSING');
    return {
      revision: row.revision,
      state: row.state,
      activeCandidateId: row.active_candidate_id,
      activeEvaluationId: row.active_evaluation_id,
      activeApprovalId: row.active_approval_id,
      activeAuthorizationId: row.active_authorization_id,
      previousCandidateId: row.previous_candidate_id,
      previousEvaluationId: row.previous_evaluation_id,
      previousApprovalId: row.previous_approval_id,
      previousAuthorizationId: row.previous_authorization_id,
      observationState: row.observation_state,
      reasonCode: row.reason_code,
      updatedAtMs: row.updated_at_ms,
    };
  }

  activatePolicy(input: {
    readonly slot: EvolutionSlot;
    readonly problemClass?: string;
    readonly programmeId: string;
    readonly expectedPolicyRevision: number;
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly contextQaEvaluationId: string | null;
    readonly modelRoute?: { readonly profileId: string; readonly generation: number; readonly activationRevision: number };
    readonly approvalId: string | null;
    readonly authorizationId: string;
    readonly nowMs: number;
  }): number {
    if (input.approvalId === null && input.slot.kind === 'BEHAVIOR_POLICY') throw new Error('EVOLUTION_POLICY_APPROVAL_REQUIRED');
    if (input.slot.kind === 'TASK_CAPABILITY') {
      if (input.problemClass === undefined) throw new Error('CAPABILITY_ACTIVATION_CLASS_REQUIRED');
      const primary = this.db.get<{ slot_id: string }>(
        `SELECT slot_id FROM ev_policy_state WHERE programme_id = ? AND slot_kind = 'TASK_CAPABILITY'
         AND state = 'ACTIVE' AND json_extract(owner_commit_refs_json,'$.problemClass') = ?`,
        input.programmeId,
        input.problemClass,
      );
      if (primary !== undefined && primary.slot_id !== input.slot.id) throw new Error('CAPABILITY_ACTIVATION_PRIMARY_CONFLICT');
      const activeCount = this.db.get<{ count: number }>(
        `SELECT count(*) AS count FROM ev_policy_state WHERE programme_id = ? AND slot_kind = 'TASK_CAPABILITY'
         AND state = 'ACTIVE' AND slot_id <> ?`,
        input.programmeId,
        input.slot.id,
      )!.count;
      if (activeCount >= 12) throw new Error('CAPABILITY_ACTIVATION_CAPACITY');
      this.db.run(
        `INSERT OR IGNORE INTO ev_policy_state (programme_id,slot_kind,slot_id,updated_at_ms)
        VALUES (?, 'TASK_CAPABILITY', ?, ?)`,
        input.programmeId,
        input.slot.id,
        input.nowMs,
      );
    }
    const prior = this.policyState(input.programmeId, input.slot);
    if (prior.revision !== input.expectedPolicyRevision) throw new Error('EVOLUTION_POLICY_CONFLICT');
    const nudge = this.hasNudgeLineage(input.candidateId);
    const changed = this.db.run(
      `UPDATE ev_policy_state SET revision = revision + 1, state = 'ACTIVE',
         active_candidate_id = ?, active_evaluation_id = ?, active_approval_id = ?, active_authorization_id = ?,
         previous_candidate_id = ?, previous_evaluation_id = ?, previous_approval_id = ?, previous_authorization_id = ?,
         owner_commit_refs_json = ?, reason_code = NULL, updated_at_ms = ?
       WHERE slot_kind = ? AND slot_id = ? AND programme_id = ? AND revision = ?`,
      input.candidateId,
      input.evaluationId,
      input.approvalId,
      input.authorizationId,
      prior.state === 'ACTIVE' ? prior.activeCandidateId : null,
      prior.state === 'ACTIVE' ? prior.activeEvaluationId : null,
      prior.state === 'ACTIVE' ? prior.activeApprovalId : null,
      prior.state === 'ACTIVE' ? prior.activeAuthorizationId : null,
      JSON.stringify(
        input.slot.kind === 'TASK_CAPABILITY'
          ? { problemClass: input.problemClass }
          : input.slot.kind === 'LEARNING_METHOD'
            ? { learningMethodEvaluationId: input.evaluationId }
            : { contextEvaluationId: input.contextQaEvaluationId, ...(input.modelRoute === undefined ? {} : { modelRoute: input.modelRoute }) },
      ),
      input.nowMs,
      input.slot.kind,
      input.slot.id,
      input.programmeId,
      input.expectedPolicyRevision,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_POLICY_CONFLICT');
    if (input.slot.kind === 'BEHAVIOR_POLICY')
      this.db.run(
        `INSERT INTO ev_observations (
         observation_id, evaluation_id, candidate_id, kind, state, started_at_ms, ends_at_ms, cg_terminal_cursor,
         nudge_state, nudge_ends_at_ms
       ) VALUES (?, ?, ?, 'ACTIVE', 'OBSERVING', ?, ?, (SELECT last_seq FROM cg_terminal_sequence WHERE id = 1), ?, ?)`,
        input.approvalId,
        input.evaluationId,
        input.candidateId,
        input.nowMs,
        input.nowMs + 14 * 86_400_000,
        nudge ? 'OBSERVING' : null,
        nudge ? input.nowMs + 30 * 86_400_000 : null,
      );
    return prior.revision + 1;
  }

  activateDecisionSupportPolicy(input: {
    readonly programmeId: string;
    readonly expectedPolicyRevision: number;
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly contextQaEvaluationId: string | null;
    readonly authorizationId: string;
    readonly modelRoute?: { readonly profileId: string; readonly generation: number; readonly activationRevision: number };
    readonly nowMs: number;
  }): number {
    const prior = this.policyState(input.programmeId, BEHAVIOR_POLICY_SLOT);
    if (prior.state === 'SUSPENDED' || prior.revision !== input.expectedPolicyRevision) throw new Error('EVOLUTION_POLICY_CONFLICT');
    const changed = this.db.run(
      `UPDATE ev_policy_state SET revision = revision + 1, state = 'ACTIVE',
         active_candidate_id = ?, active_evaluation_id = ?, active_approval_id = NULL, active_authorization_id = ?,
         previous_candidate_id = ?, previous_evaluation_id = ?, previous_approval_id = ?, previous_authorization_id = ?,
         owner_commit_refs_json = ?, reason_code = NULL, updated_at_ms = ?
       WHERE slot_kind = 'BEHAVIOR_POLICY' AND slot_id = 'default' AND programme_id = ? AND revision = ? AND state IN ('BASELINE', 'ACTIVE')`,
      input.candidateId,
      input.evaluationId,
      input.authorizationId,
      prior.state === 'ACTIVE' ? prior.activeCandidateId : null,
      prior.state === 'ACTIVE' ? prior.activeEvaluationId : null,
      prior.state === 'ACTIVE' ? prior.activeApprovalId : null,
      prior.state === 'ACTIVE' ? prior.activeAuthorizationId : null,
      JSON.stringify({ contextEvaluationId: input.contextQaEvaluationId, ...(input.modelRoute === undefined ? {} : { modelRoute: input.modelRoute }) }),
      input.nowMs,
      input.programmeId,
      input.expectedPolicyRevision,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_POLICY_CONFLICT');
    this.db.run(
      `INSERT INTO ev_observations (
         observation_id, evaluation_id, candidate_id, kind, state, started_at_ms, ends_at_ms, cg_terminal_cursor
       ) VALUES (?, ?, ?, 'ACTIVE', 'OBSERVING', ?, ?, (SELECT last_seq FROM cg_terminal_sequence WHERE id = 1))`,
      input.authorizationId,
      input.evaluationId,
      input.candidateId,
      input.nowMs,
      input.nowMs + 14 * 86_400_000,
    );
    return prior.revision + 1;
  }

  consumeDecisionSupportEvidence(evaluationId: string, authorizationId: string): boolean {
    const total = this.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?`, evaluationId)?.count ?? 0;
    if (total < 4) return false;
    const changed = this.db.run(
      `UPDATE ev_decision_support_attributions SET consumed_for_upward_authorization_id = ?
       WHERE consumed_for_upward_authorization_id IS NULL
         AND attribution_id IN (SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ?)`,
      authorizationId,
      evaluationId,
    );
    return changed.changes === total;
  }

  renewContextPolicy(input: {
    readonly programmeId: string;
    readonly expectedPolicyRevision: number;
    readonly candidateId: string;
    readonly baselineEvaluationId: string;
    readonly evaluationId: string;
    readonly contextQaEvaluationId: string | null;
    readonly modelRoute?: { readonly profileId: string; readonly generation: number; readonly activationRevision: number };
    readonly approvalId: string;
    readonly authorizationId: string;
    readonly nowMs: number;
  }): number {
    const nudge = this.hasNudgeLineage(input.candidateId);
    const changed = this.db.run(
      `UPDATE ev_policy_state SET revision = revision + 1,
         active_evaluation_id = ?, active_approval_id = ?, active_authorization_id = ?, owner_commit_refs_json = ?,
         reason_code = NULL, updated_at_ms = ?
       WHERE slot_kind = 'BEHAVIOR_POLICY' AND slot_id = 'default' AND programme_id = ? AND revision = ? AND state = 'ACTIVE'
         AND active_candidate_id = ? AND active_evaluation_id = ?`,
      input.evaluationId,
      input.approvalId,
      input.authorizationId,
      JSON.stringify({ contextEvaluationId: input.contextQaEvaluationId, ...(input.modelRoute === undefined ? {} : { modelRoute: input.modelRoute }) }),
      input.nowMs,
      input.programmeId,
      input.expectedPolicyRevision,
      input.candidateId,
      input.baselineEvaluationId,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_POLICY_CONFLICT');
    this.db.run(
      `INSERT INTO ev_observations (
         observation_id, evaluation_id, candidate_id, kind, state, started_at_ms, ends_at_ms, cg_terminal_cursor,
         nudge_state, nudge_ends_at_ms
       ) VALUES (?, ?, ?, 'ACTIVE', 'OBSERVING', ?, ?, (SELECT last_seq FROM cg_terminal_sequence WHERE id = 1), ?, ?)`,
      input.approvalId,
      input.evaluationId,
      input.candidateId,
      input.nowMs,
      input.nowMs + 14 * 86_400_000,
      nudge ? 'OBSERVING' : null,
      nudge ? input.nowMs + 30 * 86_400_000 : null,
    );
    return input.expectedPolicyRevision + 1;
  }

  suspendBehaviorPolicyForBinding(input: {
    readonly programmeId: string;
    readonly evaluationId: string;
    readonly expectedPolicyRevision: number;
    readonly reasonCode: 'QA_QUALIFICATION_EXPIRED' | 'QA_BINDING_CHANGED' | 'COGNITION_BINDING_CHANGED';
    readonly nowMs: number;
  }): boolean {
    const changed = this.db.run(
      `UPDATE ev_policy_state SET state = 'SUSPENDED', revision = revision + 1,
         reason_code = ?, updated_at_ms = ?
       WHERE slot_kind = 'BEHAVIOR_POLICY' AND slot_id = 'default' AND programme_id = ? AND active_evaluation_id = ? AND revision = ?
         AND state = 'ACTIVE'`,
      input.reasonCode,
      input.nowMs,
      input.programmeId,
      input.evaluationId,
      input.expectedPolicyRevision,
    );
    if (changed.changes !== 1) return false;
    this.db.run(
      `UPDATE ev_observations SET state = 'INCONCLUSIVE', revision = revision + 1,
         result_json = ? WHERE evaluation_id = ? AND kind = 'ACTIVE' AND state = 'OBSERVING'`,
      JSON.stringify({ reasonCode: input.reasonCode }),
      input.evaluationId,
    );
    return true;
  }

  resumeContextPolicy(input: {
    readonly programmeId: string;
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly expectedPolicyRevision: number;
    readonly approvalId: string;
    readonly authorizationId: string;
    readonly nowMs: number;
  }): boolean {
    const changed = this.db.run(
      `UPDATE ev_policy_state SET state = 'ACTIVE', revision = revision + 1,
         active_approval_id = ?, active_authorization_id = ?, reason_code = NULL, updated_at_ms = ?
       WHERE slot_kind = 'BEHAVIOR_POLICY' AND slot_id = 'default' AND programme_id = ? AND active_evaluation_id = ? AND active_candidate_id = ?
         AND revision = ? AND state = 'SUSPENDED' AND reason_code = 'QA_QUALIFICATION_EXPIRED'`,
      input.approvalId,
      input.authorizationId,
      input.nowMs,
      input.programmeId,
      input.evaluationId,
      input.candidateId,
      input.expectedPolicyRevision,
    );
    if (changed.changes !== 1) return false;
    this.db.run(
      `INSERT INTO ev_observations (
         observation_id, evaluation_id, candidate_id, kind, state, started_at_ms, ends_at_ms, cg_terminal_cursor
       ) VALUES (?, ?, ?, 'ACTIVE', 'OBSERVING', ?, ?, (SELECT last_seq FROM cg_terminal_sequence WHERE id = 1))`,
      input.approvalId,
      input.evaluationId,
      input.candidateId,
      input.nowMs,
      input.nowMs + 14 * 86_400_000,
    );
    return true;
  }

  activeBehaviorPolicy(userId: string, nowMs: number) {
    if (!this.settings.read().canUseValidated) return null;
    const row = this.db.get<{
      candidateId: string;
      evaluationId: string;
      validityGeneration: number;
      payloadDigest: string;
      validUntilMs: number;
      bundleJson: string;
      authorizationId: string | null;
      approvalId: string | null;
      authorizationKind: BehaviorAuthorizationProof['kind'];
      authorizationApprovalId: string | null;
      authorizationTarget: string | null;
      candidateTarget: string;
      matchedApproval: number;
      matchedEnvelope: number;
    }>(
      `SELECT candidate.candidate_id AS candidateId, evaluation.evaluation_id AS evaluationId,
              evaluation.validity_generation AS validityGeneration,
              candidate.payload_digest AS payloadDigest, evaluation.valid_until_ms AS validUntilMs,
              candidate.bundle_json AS bundleJson,
              policy.active_authorization_id AS authorizationId, policy.active_approval_id AS approvalId,
              authorization.kind AS authorizationKind, authorization.approval_id AS authorizationApprovalId,
              authorization.target AS authorizationTarget, candidate.target AS candidateTarget,
              EXISTS (SELECT 1 FROM uc_behavior_approvals AS approval
                WHERE approval.approval_id = policy.active_approval_id
                  AND approval.candidate_id = candidate.candidate_id
                  AND approval.evaluation_id = evaluation.evaluation_id
                  AND approval.payload_digest = candidate.payload_digest) AS matchedApproval,
              EXISTS (SELECT 1 FROM uc_decision_support_envelopes AS envelope
                WHERE envelope.envelope_id = authorization.envelope_id
                  AND envelope.generation = authorization.envelope_generation) AS matchedEnvelope
       FROM ev_policy_state AS policy
       JOIN ev_programme AS programme ON programme.programme_id = policy.programme_id
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = policy.active_evaluation_id
         AND evaluation.programme_id = policy.programme_id
       JOIN ev_candidates AS candidate ON candidate.candidate_id = policy.active_candidate_id
         AND candidate.candidate_id = evaluation.candidate_id AND candidate.programme_id = policy.programme_id
       LEFT JOIN uc_behavior_activation_authorizations AS authorization
         ON authorization.authorization_id = policy.active_authorization_id
           AND authorization.candidate_id = candidate.candidate_id
           AND authorization.evaluation_id = evaluation.evaluation_id
           AND authorization.payload_digest = candidate.payload_digest
       JOIN sl_schema_metadata AS schema ON schema.metadata_id = 1
       WHERE programme.user_id = ? AND policy.slot_kind = 'BEHAVIOR_POLICY' AND policy.slot_id = 'default' AND policy.state = 'ACTIVE'
         AND evaluation.state = 'PASS' AND evaluation.restore_epoch = schema.restore_epoch
         AND evaluation.valid_until_ms > ?`,
      userId,
      nowMs,
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundleJson));
    if (behaviorPolicyDigest(bundle) !== row.payloadDigest) {
      throw new Error('EVOLUTION_ACTIVE_POLICY_CORRUPT');
    }
    if (
      this.behaviorAuthorization(
        {
          authorizationId: row.authorizationId,
          approvalId: row.approvalId,
          candidateId: row.candidateId,
          evaluationId: row.evaluationId,
          payloadDigest: row.payloadDigest,
        },
        {
          kind: row.authorizationKind,
          approval_id: row.authorizationApprovalId,
          target: row.authorizationTarget,
          candidate_target: row.candidateTarget,
          matched_approval: row.matchedApproval,
          matched_envelope: row.matchedEnvelope,
        },
      ) === null
    )
      throw new Error('EVOLUTION_ACTIVE_AUTHORIZATION_CORRUPT');
    return {
      candidateId: row.candidateId,
      evaluationId: row.evaluationId,
      validityGeneration: row.validityGeneration,
      payloadDigest: row.payloadDigest,
      validUntilMs: row.validUntilMs,
      bundle,
    };
  }

  activeContextPolicy(userId: string, nowMs: number) {
    const active = this.activeBehaviorPolicy(userId, nowMs);
    if (active === null) return null;
    const { bundle, ...identity } = active;
    return { ...identity, ...bundle.context, bundle };
  }

  frozenBehaviorPolicy(userId: string, candidateId: string, evaluationId: string, validityGeneration: number, payloadDigest: string, nowMs: number) {
    if (!this.settings.read().canUseValidated) return null;
    const row = this.db.get<{ bundleJson: string }>(
      `SELECT candidate.bundle_json AS bundleJson
       FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       JOIN sl_schema_metadata AS schema ON schema.metadata_id = 1
       WHERE programme.user_id = ? AND evaluation.evaluation_id = ? AND candidate.candidate_id = ?
         AND evaluation.state = 'PASS' AND evaluation.validity_generation = ?
         AND candidate.payload_digest = ? AND evaluation.restore_epoch = schema.restore_epoch
         AND evaluation.valid_until_ms > ?`,
      userId,
      evaluationId,
      candidateId,
      validityGeneration,
      payloadDigest,
      nowMs,
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundleJson));
    return behaviorPolicyDigest(bundle) === payloadDigest ? bundle : null;
  }

  contextPolicyTokenValid(userId: string, evaluationId: string, validityGeneration: number, payloadDigest: string, nowMs: number): boolean {
    if (!this.settings.read().canUseValidated) return false;
    return (
      this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       JOIN ev_policy_state AS policy ON policy.slot_kind = 'BEHAVIOR_POLICY' AND policy.slot_id = 'default' AND policy.programme_id =
         programme.programme_id
       JOIN sl_schema_metadata AS schema ON schema.metadata_id = 1
       WHERE programme.user_id = ? AND policy.slot_kind = 'BEHAVIOR_POLICY' AND policy.slot_id = 'default' AND policy.state = 'ACTIVE'
         AND evaluation.evaluation_id = ? AND evaluation.state = 'PASS'
         AND evaluation.validity_generation = ? AND candidate.payload_digest = ?
         AND evaluation.restore_epoch = schema.restore_epoch AND evaluation.valid_until_ms > ?`,
        userId,
        evaluationId,
        validityGeneration,
        payloadDigest,
        nowMs,
      )?.count === 1
    );
  }
}
