import type { FrozenContextEvaluationUnit, EvolutionDependency } from '../../modules/evolution/evolution-persistence-contract.js';
import type { ContextRenewalInput, ContextRequalificationInput } from '../../modules/evolution/evolution-renewal-contract.js';
import {
  BASELINE_BEHAVIOR_BUNDLE,
  BehaviorPolicyBundleSchema,
  behaviorPolicyDigest,
  type BehaviorPolicyBundle,
} from '../../modules/evolution/behavior-policy.js';
import { SqliteEvolutionRepositoryRetry } from './evolution-repository-retry.js';
import { insertModelRouteUnits } from './evolution-repository-route-units.js';
import { EvolutionCapacityExceeded } from './evolution-repository-policy.js';

export class SqliteEvolutionRepositoryEvaluation extends SqliteEvolutionRepositoryRetry {
  freezeContextEvaluation(input: {
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly analysisDay: string;
    readonly baseline: {
      readonly candidateId: string | null;
      readonly evaluationId: string | null;
      readonly budgetPercent: 100 | 75 | 50;
      readonly policyRevision: number;
      readonly contextPolicy?: BehaviorPolicyBundle['context'];
      readonly bundle?: BehaviorPolicyBundle;
    };
    readonly units: readonly FrozenContextEvaluationUnit[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void {
    this.reserveEvaluationSlot();
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'OFFLINE', 'NEW_CANDIDATE', 'CONTEXT_SELECTION_V1', NULL, ?,
                 'PROPOSING', 'CONTEXT_SAME_POOL_V1', ?, ?, ?, '{}', '{}', ?, ?)`,
      input.evaluationId,
      input.programmeId,
      input.baseline.candidateId,
      input.validUntilMs,
      input.restoreEpoch,
      JSON.stringify(input.baseline),
      input.nowMs,
      input.nowMs,
    );
    this.advanceCommandGeneration(input.programmeId);
    this.insertFrozenContextUnits(input.evaluationId, input.units, input.dependencies);
    this.db.run(
      `UPDATE ev_programme SET last_analysis_day = ?, last_analysis_unit_count = ?
       WHERE programme_id = ?`,
      input.analysisDay,
      input.units.length,
      input.programmeId,
    );
  }

  freezeContextRenewal(input: ContextRenewalInput): void {
    if (input.units.length + (input.cognition?.units.length ?? 0) + (input.route?.units.length ?? 0) > 100 || input.dependencies.length > 1_000)
      throw new EvolutionCapacityExceeded('EVOLUTION_EVALUATION_CAPACITY');
    this.reserveEvaluationSlot();
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'OFFLINE', 'RENEW_ACTIVE', 'CONTEXT_SELECTION_V1', ?, ?,
                 'QUEUED', 'CONTEXT_ACCEPTABILITY_V1', ?, ?, ?, ?, '{}', ?, ?)`,
      input.evaluationId,
      input.programmeId,
      input.candidateId,
      input.candidateId,
      input.validUntilMs,
      input.restoreEpoch,
      JSON.stringify({
        ...input.baseline,
        ...(input.route === undefined
          ? {}
          : {
              activationRevision: input.route.activationRevision,
              baselineProfile: input.route.profile,
            }),
      }),
      JSON.stringify({
        ...(input.cognition === undefined
          ? {}
          : {
              contextQaEvaluationId: input.evaluationId,
              profileBindingDigest: input.cognition.profileBindingDigest,
              userMaxRounds: input.cognition.userMaxRounds,
              guidance: input.cognition.guidance,
              retry: input.cognition.retry,
            }),
        ...(input.route === undefined ? {} : { candidateProfile: input.route.profile, purposes: input.route.purposes }),
      }),
      input.nowMs,
      input.nowMs,
    );
    this.advanceCommandGeneration(input.programmeId);
    this.insertFrozenContextUnits(input.evaluationId, input.units, input.dependencies);
    for (const [index, unit] of (input.cognition?.units ?? []).entries()) {
      this.db.run(
        `INSERT INTO ev_evaluation_units (
           evaluation_id, ordinal, unit_id, group_id, split, refs_json, candidate_result_json
         ) VALUES (?, ?, ?, ?, 'VERIFICATION', ?, ?)`,
        input.evaluationId,
        input.units.length + index,
        unit.operationId,
        unit.groupId,
        JSON.stringify({
          consumer: input.cognition?.guidance ? 'CG_GUIDANCE' : 'CG_RETRY',
          originalOperationId: unit.operationId,
          terminalAtMs: unit.terminalAtMs,
          retryFact: unit.retryFact,
        }),
        input.cognition?.guidance ? null : JSON.stringify({ content: JSON.stringify(unit.retryFact) }),
      );
    }
    if (input.route !== undefined)
      insertModelRouteUnits(this.db, input.evaluationId, 'RENEW_ACTIVE', input.route.units, input.units.length + (input.cognition?.units.length ?? 0));
    const firstRoute = input.route?.units[0];
    this.db.run(
      `INSERT INTO ev_work (work_id, evaluation_id, kind, state, next_step, next_due_at_ms, created_at_ms)
       VALUES (?, ?, 'EVALUATION', 'PENDING', ?, ?, ?)`,
      `evaluation:${input.evaluationId}`,
      input.evaluationId,
      input.units.length > 0
        ? input.remote
          ? 'SELECT'
          : 'LOCAL'
        : input.cognition?.guidance || (firstRoute !== undefined && firstRoute.purpose !== 'EVIDENCE_ANSWER')
          ? 'CG_CANDIDATE'
          : firstRoute?.purpose === 'EVIDENCE_ANSWER'
            ? 'SELECT'
            : 'LOCAL',
      input.nowMs,
      input.nowMs,
    );
  }

  freezeContextRequalification(input: ContextRequalificationInput): void {
    if (input.units.length + (input.cognition?.units.length ?? 0) + (input.route?.units.length ?? 0) > 100 || input.dependencies.length > 1_000)
      throw new EvolutionCapacityExceeded('EVOLUTION_EVALUATION_CAPACITY');
    this.reserveEvaluationSlot();
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'OFFLINE', 'REQUALIFY_SUSPENDED', 'CONTEXT_SELECTION_V1', ?, NULL,
                 'QUEUED', 'CONTEXT_SAME_POOL_V1', ?, ?, ?, ?, '{}', ?, ?)`,
      input.evaluationId,
      input.programmeId,
      input.candidateId,
      input.validUntilMs,
      input.restoreEpoch,
      JSON.stringify({
        candidateId: null,
        evaluationId: null,
        budgetPercent: 100,
        policyRevision: input.policyRevision,
        suspendedEvaluationId: input.suspendedEvaluationId,
        bundle: BASELINE_BEHAVIOR_BUNDLE,
        ...(input.route === undefined
          ? {}
          : {
              activationRevision: input.route.activationRevision,
              baselineProfile: input.route.baselineProfile,
            }),
      }),
      JSON.stringify({
        ...(input.cognition === undefined
          ? {}
          : {
              contextQaEvaluationId: input.evaluationId,
              profileBindingDigest: input.cognition.profileBindingDigest,
              userMaxRounds: input.cognition.userMaxRounds,
              retryGate: input.cognition.retryGate,
            }),
        ...(input.route === undefined ? {} : { candidateProfile: input.route.profile, purposes: input.route.purposes }),
      }),
      input.nowMs,
      input.nowMs,
    );
    this.advanceCommandGeneration(input.programmeId);
    this.insertFrozenContextUnits(input.evaluationId, input.units, input.dependencies);
    if (input.cognition !== undefined) this.insertCognitionRequalificationUnits(input.evaluationId, input.units.length, input.cognition);
    if (input.route !== undefined)
      insertModelRouteUnits(this.db, input.evaluationId, 'REQUALIFY_SUSPENDED', input.route.units, input.units.length + (input.cognition?.units.length ?? 0));
    const firstRoute = input.route?.units[0];
    this.db.run(
      `INSERT INTO ev_work (work_id, evaluation_id, kind, state, next_step, next_due_at_ms, created_at_ms)
       VALUES (?, ?, 'EVALUATION', 'PENDING', ?, ?, ?)`,
      `evaluation:${input.evaluationId}`,
      input.evaluationId,
      input.units.length > 0
        ? input.remote
          ? 'SELECT'
          : 'LOCAL'
        : input.cognition?.guidance || (firstRoute !== undefined && firstRoute.purpose !== 'EVIDENCE_ANSWER')
          ? 'CG_BASELINE'
          : firstRoute?.purpose === 'EVIDENCE_ANSWER'
            ? 'SELECT'
            : 'LOCAL',
      input.nowMs,
      input.nowMs,
    );
  }

  private insertFrozenContextUnits(evaluationId: string, units: readonly FrozenContextEvaluationUnit[], dependencies: readonly EvolutionDependency[]): void {
    for (const [ordinal, unit] of units.entries()) {
      this.db.run(
        `INSERT INTO ev_evaluation_units (
           evaluation_id, ordinal, unit_id, group_id, split, refs_json
         ) VALUES (?, ?, ?, ?, ?, ?)`,
        evaluationId,
        ordinal,
        unit.unitId,
        unit.groupId,
        unit.split,
        JSON.stringify({
          feedbackRefs: unit.feedbackRefs,
          runIds: unit.runIds,
          ...(unit.controlledInput === undefined ? {} : { controlledInput: unit.controlledInput }),
        }),
      );
    }
    for (const dependency of dependencies) {
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (
           evaluation_id, owner, ref_kind, ref_id, ref_generation
         ) VALUES (?, ?, ?, ?, ?)`,
        evaluationId,
        dependency.owner,
        dependency.refKind,
        dependency.refId,
        dependency.refGeneration,
      );
    }
  }

  trainingContextUnits(evaluationId: string): readonly FrozenContextEvaluationUnit[] {
    return this.db
      .all<{
        unit_id: string;
        group_id: string;
        split: 'TRAINING';
        refs_json: string;
      }>(
        `SELECT unit_id, group_id, split, refs_json FROM ev_evaluation_units
       WHERE evaluation_id = ? AND split = 'TRAINING'
         AND json_extract(refs_json, '$.consumer') IS NULL ORDER BY ordinal LIMIT 100`,
        evaluationId,
      )
      .map((row) => {
        const refs = JSON.parse(row.refs_json) as Pick<FrozenContextEvaluationUnit, 'feedbackRefs' | 'runIds' | 'controlledInput'>;
        return { unitId: row.unit_id, groupId: row.group_id, split: row.split, ...refs };
      });
  }

  contextEvaluationUnits(evaluationId: string): readonly (FrozenContextEvaluationUnit & { readonly ordinal: number })[] {
    return this.db
      .all<{
        ordinal: number;
        unit_id: string;
        group_id: string;
        split: 'TRAINING' | 'VERIFICATION';
        refs_json: string;
      }>(
        `SELECT ordinal, unit_id, group_id, split, refs_json FROM ev_evaluation_units
       WHERE evaluation_id = ? AND (json_extract(refs_json, '$.consumer') IS NULL OR
         json_extract(refs_json, '$.consumer') = 'MODEL_ROUTE_QA')
       ORDER BY ordinal LIMIT 100`,
        evaluationId,
      )
      .map((row) => ({
        ordinal: row.ordinal,
        unitId: row.unit_id,
        groupId: row.group_id,
        split: row.split,
        ...(JSON.parse(row.refs_json) as Pick<FrozenContextEvaluationUnit, 'feedbackRefs' | 'runIds' | 'packId' | 'controlledInput'>),
      }));
  }

  contextEvaluationIdentity(evaluationId: string) {
    return (
      this.db.get<{
        programmeId: string;
        bundleJson: string;
        payloadDigest: string;
        validUntilMs: number;
        baselineBudgetPercent: 100 | 75 | 50;
        intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED';
      }>(
        `SELECT evaluation.programme_id AS programmeId, candidate.bundle_json AS bundleJson,
              candidate.payload_digest AS payloadDigest, evaluation.valid_until_ms AS validUntilMs,
              json_extract(evaluation.activation_precondition_json, '$.budgetPercent') AS baselineBudgetPercent,
              evaluation.intent
       FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       WHERE evaluation.evaluation_id = ? AND evaluation.state = 'QUEUED'`,
        evaluationId,
      ) ?? null
    );
  }

  contextJudgmentObjective(evaluationId: string): 'QUALITY' | 'RESOURCE' {
    const row = this.db.get<{ objective: string | null }>(
      `SELECT json_extract(candidate.binding_json, '$.objective') AS objective
       FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       WHERE evaluation.evaluation_id = ?`,
      evaluationId,
    );
    if (row?.objective === 'QUALITY' || row?.objective === 'RESOURCE') return row.objective;
    if (row?.objective === null) return 'RESOURCE';
    throw new Error('EVOLUTION_EVALUATION_OBJECTIVE_INVALID');
  }

  contextBaseline(evaluationId: string) {
    const row = this.db.get<{ activation_precondition_json: string }>(
      "SELECT activation_precondition_json FROM ev_evaluations WHERE evaluation_id = ? AND state = 'PROPOSING'",
      evaluationId,
    );
    if (row === undefined) throw new Error('EVOLUTION_BASELINE_UNAVAILABLE');
    const baseline = JSON.parse(row.activation_precondition_json) as {
      candidateId: string | null;
      evaluationId: string | null;
      budgetPercent: number;
      policyRevision: number;
      contextPolicy?: BehaviorPolicyBundle['context'];
      bundle?: BehaviorPolicyBundle;
    };
    if (![100, 75, 50].includes(baseline.budgetPercent)) throw new Error('EVOLUTION_BASELINE_CORRUPT');
    const contextPolicy = BehaviorPolicyBundleSchema.parse({
      ...BASELINE_BEHAVIOR_BUNDLE,
      context: baseline.contextPolicy ?? { ...BASELINE_BEHAVIOR_BUNDLE.context, optionalBudgetPercent: baseline.budgetPercent },
    }).context;
    const bundle = baseline.bundle === undefined ? { ...BASELINE_BEHAVIOR_BUNDLE, context: contextPolicy } : BehaviorPolicyBundleSchema.parse(baseline.bundle);
    if (JSON.stringify(bundle.context) !== JSON.stringify(contextPolicy)) throw new Error('EVOLUTION_BASELINE_CORRUPT');
    return { ...baseline, budgetPercent: baseline.budgetPercent as 100 | 75 | 50, contextPolicy, bundle };
  }

  candidateTrainingEvaluationId(candidateId: string): string | null {
    return (
      this.db.get<{ training_evaluation_id: string }>('SELECT training_evaluation_id FROM ev_candidates WHERE candidate_id = ?', candidateId)
        ?.training_evaluation_id ?? null
    );
  }

  contextCandidatePolicy(candidateId: string): { readonly context: BehaviorPolicyBundle['context']; readonly remote: boolean } | null {
    const row = this.db.get<{ bundle_json: string; payload_digest: string; binding_json: string }>(
      'SELECT bundle_json, payload_digest, binding_json FROM ev_candidates WHERE candidate_id = ?',
      candidateId,
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundle_json));
    if (behaviorPolicyDigest(bundle) !== row.payload_digest) return null;
    const binding = JSON.parse(row.binding_json) as { kind?: string };
    if (binding.kind !== 'CONTEXT_SAME_POOL_LIST_ONLY' && binding.kind !== 'CONTEXT_REMOTE_PREVIEW') return null;
    return { context: bundle.context, remote: binding.kind === 'CONTEXT_REMOTE_PREVIEW' };
  }

  activeContextObservationStartedAt(evaluationId: string): number | null {
    return (
      this.db.get<{ started_at_ms: number }>(
        `SELECT started_at_ms FROM ev_observations WHERE evaluation_id = ? AND kind = 'ACTIVE'
       ORDER BY started_at_ms DESC LIMIT 1`,
        evaluationId,
      )?.started_at_ms ?? null
    );
  }

  hasContextRenewal(evaluationId: string): boolean {
    return (
      this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ev_evaluations
       WHERE intent = 'RENEW_ACTIVE' AND baseline_candidate_id =
         (SELECT candidate_id FROM ev_evaluations WHERE evaluation_id = ?)
         AND json_extract(activation_precondition_json, '$.evaluationId') = ?`,
        evaluationId,
        evaluationId,
      )?.count !== 0
    );
  }

  eligibleNudge(programmeId: string, nowMs: number) {
    const count = this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_nudge_presentations WHERE programme_id = ?', programmeId)?.count ?? 0;
    if (count >= 1_000) return null;
    const last = this.db.get<{ presented_at_ms: number }>(
      `SELECT presented_at_ms FROM ev_nudge_presentations WHERE programme_id = ?
       ORDER BY presented_at_ms DESC LIMIT 1`,
      programmeId,
    );
    if (last !== undefined && last.presented_at_ms + 7 * 86_400_000 > nowMs) return null;
    return (
      this.db.get<{ candidateId: string; evaluationId: string; promptRevision: number }>(
        `SELECT candidate.candidate_id AS candidateId, evaluation.evaluation_id AS evaluationId,
              evaluation.revision AS promptRevision
       FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       JOIN sl_schema_metadata AS schema ON schema.metadata_id = 1
       WHERE evaluation.programme_id = ? AND evaluation.mode = 'OFFLINE'
         AND evaluation.state IN ('AWAITING_JUDGMENT', 'PASS')
         AND evaluation.valid_until_ms > ? AND evaluation.restore_epoch = schema.restore_epoch
         AND NOT EXISTS (SELECT 1 FROM ev_nudge_presentations AS presentation
           WHERE presentation.candidate_id = candidate.candidate_id AND presentation.prompt_revision = evaluation.revision)
         AND NOT EXISTS (SELECT 1 FROM ev_policy_state AS policy
           WHERE policy.programme_id = evaluation.programme_id AND policy.active_candidate_id = candidate.candidate_id)
       ORDER BY evaluation.created_at_ms DESC, evaluation.evaluation_id DESC LIMIT 1`,
        programmeId,
        nowMs,
      ) ?? null
    );
  }

  nudgePresentation(commandId: string) {
    return (
      this.db.get<{ programmeId: string; candidateId: string; promptRevision: number; presentationId: string }>(
        `SELECT programme_id AS programmeId, candidate_id AS candidateId,
              prompt_revision AS promptRevision, presentation_id AS presentationId
       FROM ev_nudge_presentations WHERE command_id = ?`,
        commandId,
      ) ?? null
    );
  }

  nudgeFeedbackTarget(userId: string, presentationId: string) {
    return (
      this.db.get<{ programmeId: string; feedbackRef: string | null }>(
        `SELECT presentation.programme_id AS programmeId, presentation.feedback_ref AS feedbackRef
       FROM ev_nudge_presentations AS presentation
       JOIN ev_programme AS programme ON programme.programme_id = presentation.programme_id
       WHERE presentation.presentation_id = ? AND programme.user_id = ?`,
        presentationId,
        userId,
      ) ?? null
    );
  }

  attachNudgeFeedback(presentationId: string, expectedRef: string | null, sourceRevisionId: string): void {
    const changed = this.db.run(
      `UPDATE ev_nudge_presentations SET feedback_ref = ?
       WHERE presentation_id = ? AND feedback_ref IS ?`,
      sourceRevisionId,
      presentationId,
      expectedRef,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_NUDGE_FEEDBACK_CONFLICT');
  }

  recordNudgePresentation(input: {
    readonly programmeId: string;
    readonly candidateId: string;
    readonly promptRevision: number;
    readonly presentationId: string;
    readonly commandId: string;
    readonly nowMs: number;
  }): void {
    this.db.run(
      `INSERT INTO ev_nudge_presentations (
         presentation_id, programme_id, candidate_id, prompt_revision, mode, command_id, presented_at_ms
       ) VALUES (?, ?, ?, ?, 'NORMAL', ?, ?)`,
      input.presentationId,
      input.programmeId,
      input.candidateId,
      input.promptRevision,
      input.commandId,
      input.nowMs,
    );
  }

  latestContextEvaluationRunIds(programmeId: string): readonly string[] {
    const latest = this.db.get<{ evaluation_id: string }>(
      `SELECT evaluation_id FROM ev_evaluations WHERE programme_id = ? AND mode = 'OFFLINE'
       AND target = 'CONTEXT_SELECTION_V1' ORDER BY created_at_ms DESC, evaluation_id DESC LIMIT 1`,
      programmeId,
    );
    if (latest === undefined) return [];
    const runs = new Set<string>();
    for (const row of this.db.all<{ refs_json: string }>(
      `SELECT refs_json FROM ev_evaluation_units WHERE evaluation_id = ?
       AND json_extract(refs_json, '$.consumer') IS NULL ORDER BY ordinal LIMIT 100`,
      latest.evaluation_id,
    )) {
      const refs = JSON.parse(row.refs_json) as { runIds: string[] };
      for (const runId of refs.runIds) runs.add(runId);
    }
    return [...runs];
  }

  priorContextVerificationRunIds(programmeId: string): readonly string[] {
    const runs = new Set<string>();
    for (const row of this.db.all<{ refs_json: string }>(
      `SELECT unit.refs_json FROM ev_evaluation_units AS unit
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = unit.evaluation_id
       WHERE evaluation.programme_id = ? AND evaluation.target = 'CONTEXT_SELECTION_V1'
         AND evaluation.mode = 'OFFLINE' AND unit.split = 'VERIFICATION'
         AND json_extract(unit.refs_json, '$.consumer') IS NULL
       ORDER BY evaluation.created_at_ms DESC, evaluation.evaluation_id DESC, unit.ordinal
       LIMIT 10000`,
      programmeId,
    )) {
      const refs = JSON.parse(row.refs_json) as { runIds: string[] };
      for (const runId of refs.runIds) runs.add(runId);
    }
    return [...runs];
  }

  settleContextProposal(input: {
    readonly evaluationId: string;
    readonly candidateId: string | null;
    readonly programmeId: string;
    readonly bundleJson: string | null;
    readonly payloadDigest: string | null;
    readonly validUntilMs: number;
    readonly reasonCode: string;
    readonly nextStep: 'LOCAL' | 'SELECT';
    readonly parentCandidateId: string | null;
    readonly nowMs: number;
  }): void {
    if (input.candidateId !== null) {
      if (input.bundleJson === null || input.payloadDigest === null) throw new Error('EVOLUTION_PROPOSAL_INVALID');
      if ((this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_candidates')?.count ?? 0) >= 200)
        throw new EvolutionCapacityExceeded('EVOLUTION_CANDIDATE_CAPACITY');
      this.db.run(
        `INSERT INTO ev_candidates (
           candidate_id, programme_id, parent_candidate_id, target, bundle_json,
           payload_digest, training_evaluation_id, prediction_json, rationale_code,
           binding_json, producer_version, created_at_ms, proposal_expires_at_ms
         ) VALUES (?, ?, ?, 'CONTEXT_SELECTION_V1', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.candidateId,
        input.programmeId,
        input.parentCandidateId,
        input.bundleJson,
        input.payloadDigest,
        input.evaluationId,
        '{"kind":"NOT_ESTIMATED"}',
        input.reasonCode,
        JSON.stringify({
          kind: input.nextStep === 'LOCAL' ? 'CONTEXT_SAME_POOL_LIST_ONLY' : 'CONTEXT_REMOTE_PREVIEW',
          objective: input.reasonCode === 'CONTEXT_TOO_LONG' || input.reasonCode === 'CONTEXT_OPTIONAL_BUDGET' ? 'RESOURCE' : 'QUALITY',
        }),
        input.nextStep === 'LOCAL' ? 'CONTEXT_OPTIONAL_BUDGET_V1' : 'CONTEXT_REMOTE_PREVIEW_V1',
        input.nowMs,
        input.validUntilMs,
      );
    }
    const changed = this.db.run(
      `UPDATE ev_evaluations
       SET candidate_id = ?, state = ?, result_json = ?, revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = ? AND programme_id = ? AND state = 'PROPOSING'`,
      input.candidateId,
      input.candidateId === null ? 'NO_CANDIDATE' : 'QUEUED',
      input.candidateId === null ? JSON.stringify({ reasonCode: input.reasonCode }) : null,
      input.nowMs,
      input.evaluationId,
      input.programmeId,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_PROPOSAL_STALE');
    if (input.candidateId !== null) {
      this.db.run(
        `INSERT INTO ev_work (
           work_id, evaluation_id, kind, state, next_step, next_due_at_ms, created_at_ms
         ) VALUES (?, ?, 'EVALUATION', 'PENDING', ?, ?, ?)`,
        `evaluation:${input.evaluationId}`,
        input.evaluationId,
        input.nextStep,
        input.nowMs,
        input.nowMs,
      );
    }
  }

  recoverExpiredEvaluationClaims(nowMs: number): number {
    const recovered = this.db.run(
      `UPDATE ev_work SET
         state = CASE WHEN attempts >= 2 THEN 'FAILED' ELSE 'PENDING' END,
         attempts = attempts + 1, claim_token = NULL, lease_until_ms = NULL,
         next_due_at_ms = ?
       WHERE kind = 'EVALUATION' AND state = 'CLAIMED' AND lease_until_ms <= ?`,
      nowMs + 60_000,
      nowMs,
    ).changes;
    this.db.run(
      `UPDATE ev_evaluations SET state = 'INSUFFICIENT',
         result_json = '{"reasonCode":"EVALUATION_LEASE_EXHAUSTED"}', revision = revision + 1,
         updated_at_ms = ?
       WHERE evaluation_id IN (SELECT evaluation_id FROM ev_work WHERE state = 'FAILED')
         AND state = 'QUEUED'`,
      nowMs,
    );
    this.closeFailedShadowObservations();
    return recovered;
  }

  claimDueEvaluation(nowMs: number, claimToken: string, leaseUntilMs: number): string | null {
    if (!this.settings.read().enabled) return null;
    return this.db.transaction(() => {
      const row = this.db.get<{ work_id: string }>(
        `SELECT work.work_id FROM ev_work AS work
         JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
         JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
         WHERE work.kind = 'EVALUATION' AND work.next_step = 'LOCAL' AND work.state = 'PENDING'
           AND work.next_due_at_ms <= ?
         ORDER BY CASE evaluation.mode WHEN 'OFFLINE' THEN 0 ELSE 1 END,
                  work.next_due_at_ms, work.work_id LIMIT 1`,
        nowMs,
      );
      if (row === undefined) return null;
      const claimed = this.db.run(
        `UPDATE ev_work SET state = 'CLAIMED', claim_token = ?, lease_until_ms = ?
         WHERE work_id = ? AND state = 'PENDING' AND next_due_at_ms <= ?`,
        claimToken,
        leaseUntilMs,
        row.work_id,
        nowMs,
      );
      return claimed.changes === 1 ? row.work_id : null;
    });
  }

  renewEvaluationClaim(workId: string, claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE ev_work SET lease_until_ms = ?
       WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ? AND lease_until_ms > ?`,
        leaseUntilMs,
        workId,
        claimToken,
        Date.now(),
      ).changes === 1
    );
  }

  saveContextUnitResult(input: {
    readonly evaluationId: string;
    readonly ordinal: number;
    readonly baseline: string | null;
    readonly candidate: string | null;
    readonly blindLeftArm: 'BASELINE' | 'CANDIDATE' | null;
    readonly reason: string | null;
    readonly expiresAtMs: number | null;
    readonly dependencies: readonly EvolutionDependency[];
  }): void {
    const result = this.db.run(
      `UPDATE ev_evaluation_units
       SET baseline_result_json = ?, candidate_result_json = ?, blind_left_arm = ?, invalidation_reason = ?
       WHERE evaluation_id = ? AND ordinal = ?`,
      input.baseline,
      input.candidate,
      input.blindLeftArm,
      input.reason,
      input.evaluationId,
      input.ordinal,
    );
    if (result.changes !== 1) throw new Error('EVOLUTION_UNIT_MISSING');
    if (input.expiresAtMs !== null) {
      this.db.run(
        `UPDATE ev_evaluations SET valid_until_ms = MIN(valid_until_ms, ?)
         WHERE evaluation_id = ?`,
        input.expiresAtMs,
        input.evaluationId,
      );
    }
    for (const dependency of input.dependencies) {
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (
           evaluation_id, owner, ref_kind, ref_id, ref_generation
         ) VALUES (?, ?, ?, ?, ?)`,
        input.evaluationId,
        dependency.owner,
        dependency.refKind,
        dependency.refId,
        dependency.refGeneration,
      );
    }
  }

  finishContextEvaluation(
    workId: string,
    claimToken: string,
    state: 'AWAITING_JUDGMENT' | 'FAIL' | 'INSUFFICIENT' | 'INVALIDATED',
    resultJson: string,
    nowMs: number,
  ): boolean {
    const work = this.db.get<{ evaluation_id: string; next_step: string; intent: string }>(
      `SELECT work.evaluation_id, work.next_step, evaluation.intent FROM ev_work AS work
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
       WHERE work.work_id = ? AND work.state = 'CLAIMED'
       AND work.claim_token = ? AND work.lease_until_ms > ?`,
      workId,
      claimToken,
      nowMs,
    );
    if (work === undefined) return false;
    if (state === 'AWAITING_JUDGMENT' && work.next_step === 'LOCAL') {
      const next = this.db.get<{ ordinal: number; consumer: string }>(
        `SELECT ordinal, json_extract(refs_json, '$.consumer') AS consumer FROM ev_evaluation_units
         WHERE evaluation_id = ? AND json_extract(refs_json, '$.consumer') IN
           ('CG_GUIDANCE', 'MODEL_ROUTE_INTERPRETATION', 'MODEL_ROUTE_CONSOLIDATION', 'MODEL_ROUTE_QA')
         ORDER BY ordinal LIMIT 1`,
        work.evaluation_id,
      );
      if (next !== undefined) {
        const updated = this.db.run(
          `UPDATE ev_evaluations SET result_json = ?, updated_at_ms = ?
           WHERE evaluation_id = ? AND state = 'QUEUED'
             AND intent IN ('RENEW_ACTIVE', 'REQUALIFY_SUSPENDED')`,
          resultJson,
          nowMs,
          work.evaluation_id,
        ).changes;
        if (updated !== 1) return false;
        return (
          this.db.run(
            `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,
             next_step = ?,
             current_unit_ordinal = ?, cg_round_no = 1, next_due_at_ms = ?
           WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
            next.consumer === 'MODEL_ROUTE_QA' ? 'SELECT' : work.intent === 'RENEW_ACTIVE' ? 'CG_CANDIDATE' : 'CG_BASELINE',
            next.ordinal,
            nowMs,
            workId,
            claimToken,
          ).changes === 1
        );
      }
    }
    this.db.run(
      `UPDATE ev_evaluations SET state = ?, result_json = ?, revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = ? AND state = 'QUEUED'`,
      state,
      resultJson,
      nowMs,
      work.evaluation_id,
    );
    return (
      this.db.run(
        `UPDATE ev_work SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL
       WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
        workId,
        claimToken,
      ).changes === 1
    );
  }

  failEvaluationClaim(workId: string, claimToken: string, nowMs: number, errorCode: string): void {
    this.db.run(
      `UPDATE ev_work SET
         state = CASE WHEN attempts >= 2 THEN 'FAILED' ELSE 'PENDING' END,
         attempts = attempts + 1, claim_token = NULL, lease_until_ms = NULL,
         next_due_at_ms = ?
       WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
      nowMs + 60_000,
      workId,
      claimToken,
    );
    this.db.run(
      `UPDATE ev_evaluations SET state = 'INSUFFICIENT', result_json = ?,
         revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = (SELECT evaluation_id FROM ev_work WHERE work_id = ? AND state = 'FAILED')
         AND state IN ('PROPOSING', 'QUEUED')`,
      JSON.stringify({ reasonCode: errorCode }),
      nowMs,
      workId,
    );
    this.closeFailedShadowObservations();
  }

  protected closeFailedShadowObservations(): void {
    this.db.run(
      `UPDATE ev_observations SET state = 'INCONCLUSIVE', revision = revision + 1,
         result_json = (SELECT evaluation.result_json FROM ev_evaluations AS evaluation
           WHERE evaluation.evaluation_id = ev_observations.evaluation_id)
       WHERE kind = 'SHADOW' AND state = 'OBSERVING'
         AND evaluation_id IN (SELECT evaluation_id FROM ev_work WHERE state = 'FAILED')
         AND EXISTS (SELECT 1 FROM ev_evaluations AS evaluation
           WHERE evaluation.evaluation_id = ev_observations.evaluation_id AND evaluation.state = 'INSUFFICIENT')`,
    );
  }
}
