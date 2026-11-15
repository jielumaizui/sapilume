import { createHash, randomUUID } from 'node:crypto';
import { ProblemSourceRefSchema } from '../../modules/cognition/problem-thread.js';
import { readCapabilityCaseInput } from '../../modules/evolution/capability-case-evidence.js';
import {
  type CapabilityArm,
  type CapabilityCase,
  type CapabilityProtocol,
  CapabilityProtocolSchema,
  validateCapabilityCaseSplit,
} from '../../modules/evolution/capability-evaluation-protocol.js';
import { type CapabilityGap, CapabilityGapSchema } from '../../modules/evolution/capability-gap.js';
import {
  CapabilityRevisionSchema,
  capabilityDigest,
  capabilityRevisionWithinLimits,
  decodeExecutableCapabilityRevision,
  matchesJsonSchema,
} from '../../modules/evolution/capability-revision.js';
import { ChangeAnalysisOracleSchema } from '../../modules/evolution/change-analysis-cases.js';
import { canonicalJson } from '../../support/canonical-json.js';
import { SqliteEvolutionRepositoryCapabilityResults } from './evolution-repository-capability-results.js';
import { problemAssociationCurrent } from './problem-episode-associations.js';

function sourceCaseLineageHashes(item: CapabilityCase): readonly string[] {
  if (item.input.kind !== 'SOURCE_EVIDENCE_REF') return [];
  return [
    ...new Set([...item.input.inputRefs, ...item.input.lineageRefs, item.input.labelRef].map((ref) => createHash('sha256').update(ref.sourceId).digest('hex'))),
  ].sort();
}

/** Capability protocols remain detailed subjects of EV's existing evaluation owner. */
export class SqliteEvolutionRepositoryCapability extends SqliteEvolutionRepositoryCapabilityResults {
  capabilitySchemaVersion(): number {
    const version = this.db.get<{ schema_version: number }>('SELECT schema_version FROM sl_schema_metadata WHERE metadata_id = 1')?.schema_version;
    if (version === undefined || !Number.isSafeInteger(version) || version < 1) throw new Error('CAPABILITY_SCHEMA_UNAVAILABLE');
    return version;
  }

  capabilityEvaluationForRevision(userId: string, revisionId: string): string | null {
    return (
      this.db.get<{ evaluation_id: string }>(
        `SELECT learning.evaluation_id FROM ev_candidates AS candidate
      JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = candidate.learning_attempt_id
      JOIN ev_capability_bodies AS body ON body.candidate_id = candidate.candidate_id
      WHERE body.revision_id = ? AND learning.user_id = ? AND body.content_state = 'AVAILABLE'`,
        revisionId,
        userId,
      )?.evaluation_id ?? null
    );
  }

  capabilitySourceRefs(revisionId: string) {
    return this.db.all<{ sourceId: string; sourceRevisionId: string; evidenceSpanId: string }>(
      `SELECT ref.source_id AS sourceId,ref.source_revision_id AS sourceRevisionId,ref.evidence_span_id AS evidenceSpanId
       FROM ev_learning_source_refs AS ref JOIN ev_candidates AS candidate ON candidate.learning_attempt_id = ref.learning_attempt_id
       JOIN ev_capability_bodies AS body ON body.candidate_id = candidate.candidate_id
       WHERE body.revision_id = ? AND body.content_state = 'AVAILABLE' ORDER BY ref.ordinal LIMIT 64`,
      revisionId,
    );
  }

  capabilityUsePermission(authorizationId: string, candidateId: string, evaluationId: string, digest: string) {
    const row = this.db.get<{ expected_revisions_json: string; kind: string; autonomy_revision: number | null; autonomy_envelope_digest: string | null }>(
      `SELECT CASE WHEN authorization.kind='USER_APPROVAL' THEN approval.expected_revisions_json ELSE authorization.owner_watermarks_json END
        AS expected_revisions_json,authorization.kind,authorization.autonomy_revision,authorization.autonomy_envelope_digest
      FROM uc_behavior_activation_authorizations AS authorization LEFT JOIN uc_behavior_approvals AS approval ON approval.approval_id =
        authorization.approval_id
      WHERE authorization.authorization_id = ? AND authorization.candidate_id = ? AND authorization.evaluation_id = ? AND authorization.payload_digest = ?
        AND ((authorization.kind = 'USER_APPROVAL' AND approval.candidate_id = authorization.candidate_id
          AND approval.evaluation_id = authorization.evaluation_id AND approval.payload_digest = authorization.payload_digest)
          OR (authorization.kind='AUTONOMY_ENVELOPE_DERIVATION' AND authorization.target IN ('TASK_CAPABILITY_V1','LEARNING_METHOD_V1')
        AND authorization.approval_id IS NULL))`,
      authorizationId,
      candidateId,
      evaluationId,
      digest,
    );
    if (row === undefined) return null;
    if (row.kind === 'AUTONOMY_ENVELOPE_DERIVATION') {
      const policy = this.settings.autonomy.readEffective();
      if (
        row.autonomy_revision === null ||
        row.autonomy_revision > policy.revision ||
        row.autonomy_envelope_digest?.length !== 64 ||
        !policy.canUseValidated ||
        !policy.envelope?.useQualifiedCapabilities
      )
        return null;
    }
    const value = JSON.parse(row.expected_revisions_json) as Record<string, unknown>;
    return typeof value.permissionId === 'string' && Number.isSafeInteger(value.permissionGeneration)
      ? { permissionId: value.permissionId, permissionGeneration: value.permissionGeneration as number }
      : null;
  }

  listCapabilityEvaluations(userId: string, after: { createdAtMs: number; evaluationId: string } | null, limit: number, activeOnly: boolean) {
    return this.db.all<{ evaluationId: string; createdAtMs: number }>(
      `SELECT evaluation.evaluation_id AS evaluationId, evaluation.created_at_ms AS createdAtMs FROM ev_evaluations AS evaluation
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       WHERE programme.user_id = ? AND evaluation.target = 'TASK_CAPABILITY_V1' AND evaluation.retention_class = 'MATERIALIZED'
         AND NOT EXISTS (SELECT 1 FROM ev_learning_attempts AS learning WHERE learning.evaluation_id = evaluation.evaluation_id
           AND learning.orchestrator_evaluation_id IS NOT NULL)
         AND evaluation.state = 'PASS' AND json_extract(evaluation.result_json,'$.state') = 'QUALIFIED'
         AND (? = 0 OR EXISTS (SELECT 1 FROM ev_policy_state AS slot WHERE slot.programme_id = programme.programme_id
           AND slot.slot_kind = 'TASK_CAPABILITY' AND slot.state = 'ACTIVE' AND slot.active_evaluation_id = evaluation.evaluation_id))
         AND (? IS NULL OR evaluation.created_at_ms < ? OR (evaluation.created_at_ms = ? AND evaluation.evaluation_id < ?))
       ORDER BY evaluation.created_at_ms DESC, evaluation.evaluation_id DESC LIMIT ?`,
      userId,
      activeOnly ? 1 : 0,
      after?.createdAtMs ?? null,
      after?.createdAtMs ?? null,
      after?.createdAtMs ?? null,
      after?.evaluationId ?? null,
      limit,
    );
  }

  capabilityIdentityForClass(programmeId: string, problemClass: string): string | null {
    return (
      this.db.get<{ slot_id: string }>(
        `SELECT slot_id FROM ev_policy_state WHERE programme_id = ?
      AND slot_kind = 'TASK_CAPABILITY' AND json_extract(owner_commit_refs_json,'$.problemClass') = ?
      ORDER BY updated_at_ms DESC, slot_id LIMIT 1`,
        programmeId,
        problemClass,
      )?.slot_id ?? null
    );
  }

  capabilitySlotRevision(programmeId: string, capabilityId: string): number {
    return (
      this.db.get<{ revision: number }>(
        `SELECT revision FROM ev_policy_state
      WHERE programme_id = ? AND slot_kind = 'TASK_CAPABILITY' AND slot_id = ?`,
        programmeId,
        capabilityId,
      )?.revision ?? 0
    );
  }

  capabilityEpisodeDependenciesCurrent(evaluationId: string): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM ev_dependencies AS dependency
      LEFT JOIN cg_problem_episodes AS episode ON episode.episode_id = dependency.ref_id
      WHERE dependency.evaluation_id = ? AND dependency.owner = 'CG' AND dependency.ref_kind = 'EPISODE'
        AND (episode.episode_id IS NULL OR CAST(dependency.ref_generation AS INTEGER) <> episode.revision)
      LIMIT 1`,
        evaluationId,
      ) === undefined
    );
  }

  capabilityActivationSubject(userId: string, evaluationId: string) {
    const row = this.db.get<{ programmeId: string; manifestJson: string; digest: string; evaluationRevision: number }>(
      `SELECT evaluation.programme_id AS programmeId, body.manifest_json AS manifestJson,
        body.manifest_digest AS digest, evaluation.revision AS evaluationRevision
       FROM ev_evaluations AS evaluation JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       JOIN ev_capability_bodies AS body ON body.candidate_id = candidate.candidate_id
       WHERE programme.user_id = ? AND evaluation.evaluation_id = ? AND evaluation.target = 'TASK_CAPABILITY_V1'
         AND NOT EXISTS (SELECT 1 FROM ev_learning_attempts AS learning WHERE learning.evaluation_id = evaluation.evaluation_id
           AND learning.orchestrator_evaluation_id IS NOT NULL)
         AND evaluation.state = 'PASS' AND json_extract(evaluation.result_json,'$.state') = 'QUALIFIED'
         AND evaluation.retention_class = 'MATERIALIZED' AND evaluation.restore_epoch = ? AND evaluation.valid_until_ms > ?
         AND body.content_state = 'AVAILABLE' AND body.manifest_digest = candidate.payload_digest`,
      userId,
      evaluationId,
      this.currentRestoreEpoch(),
      Date.now(),
    );
    const protocol = this.capabilityProtocol(evaluationId);
    if (row === undefined || protocol === null || protocol.validUntilMs <= Date.now()) return null;
    const revision = decodeExecutableCapabilityRevision(JSON.parse(row.manifestJson));
    if (revision === null) return null;
    if (
      capabilityDigest(revision) !== row.digest ||
      revision.capabilityId !== protocol.capabilityId ||
      revision.specification.problemClass !== protocol.problemClass
    )
      return null;
    return { programmeId: row.programmeId, revision, digest: row.digest, protocol, evaluationRevision: row.evaluationRevision };
  }

  activeCapabilityLibrary(userId: string): CapabilityProtocol['initialLibrary'] {
    if (!this.settings.read().canUseValidated) return [];
    const choices = this.settings.capabilityUseChoices.read().choices;
    return this.db
      .all<{ capabilityId: string; revisionId: string; digest: string; authorizationId: string | null }>(
        `SELECT body.capability_id AS capabilityId, body.revision_id AS revisionId, body.manifest_digest AS digest,
          slot.active_authorization_id AS authorizationId
       FROM ev_policy_state AS slot JOIN ev_programme AS programme ON programme.programme_id = slot.programme_id
       JOIN ev_capability_bodies AS body ON body.candidate_id = slot.active_candidate_id
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = slot.active_evaluation_id
       WHERE programme.user_id = ? AND slot.slot_kind = 'TASK_CAPABILITY' AND slot.state = 'ACTIVE'
         AND body.content_state = 'AVAILABLE' AND evaluation.state = 'PASS' AND evaluation.valid_until_ms > ?
         AND evaluation.restore_epoch = ? ORDER BY slot.slot_id LIMIT 12`,
        userId,
        Date.now(),
        this.currentRestoreEpoch(),
      )
      .filter((item) =>
        choices.some(
          (choice) => choice.capabilityId === item.capabilityId && choice.candidateId === item.revisionId && choice.authorizationId === item.authorizationId,
        ),
      )
      .map(({ capabilityId, revisionId, digest }) => ({ capabilityId, revisionId, digest }));
  }

  candidateCapabilityMethods(
    userId: string,
    input: unknown,
    triedRootDigests: readonly string[],
    current: (capabilityId: string, revisionId: string) => boolean,
  ): readonly string[] {
    return this.activeCapabilityLibrary(userId)
      .filter((item) => {
        if (triedRootDigests.includes(item.digest) || !current(item.capabilityId, item.revisionId)) return false;
        const body = this.db.get<{ manifest_json: string }>(
          "SELECT manifest_json FROM ev_capability_bodies WHERE revision_id = ? AND content_state = 'AVAILABLE'",
          item.revisionId,
        );
        if (body === undefined) return false;
        const revision = CapabilityRevisionSchema.parse(JSON.parse(body.manifest_json));
        const spec = revision.specification;
        // Schema/qualification/permission narrow candidates; only Action checks executable applicability on the actual input.
        return capabilityDigest(revision) === item.digest && spec.problemClass === 'CHANGE_EXPLANATION_V1' && matchesJsonSchema(input, spec.inputSchema);
      })
      .map((item) => item.revisionId);
  }

  bindCapabilityCandidate(evaluationId: string, candidateId: string, nowMs: number): void {
    if (
      this.db.run(
        `UPDATE ev_evaluations SET candidate_id = ?, state = CASE WHEN state = 'PROPOSING' THEN 'QUEUED' ELSE state END,
          revision = revision + 1, updated_at_ms = ?
      WHERE evaluation_id = ? AND target IN ('TASK_CAPABILITY_V1','LEARNING_METHOD_V1') AND candidate_id IS NULL
        AND (state = 'PROPOSING' OR (state = 'INVALIDATED' AND json_extract(result_json,'$.reasonCode') = 'EVOLUTION_USE_REVOKED'))
        AND valid_until_ms > ? AND restore_epoch = ?`,
        candidateId,
        nowMs,
        evaluationId,
        nowMs,
        this.currentRestoreEpoch(),
      ).changes !== 1
    )
      throw new Error('CAPABILITY_EVALUATION_CONFLICT');
  }

  endCapabilityEvaluation(evaluationId: string | null, state: 'NO_CANDIDATE' | 'INSUFFICIENT' | 'INVALIDATED' | 'CANCELLED', reasonCode: string): void {
    if (evaluationId === null) return;
    this.db.run(
      `UPDATE ev_evaluations SET state = ?, result_json = ?, validity_generation = validity_generation + 1,
      revision = revision + 1, updated_at_ms = ? WHERE evaluation_id = ? AND target IN ('TASK_CAPABILITY_V1','LEARNING_METHOD_V1')
      AND state IN ('PROPOSING','QUEUED','RUNNING','AWAITING_JUDGMENT')`,
      state,
      canonicalJson({ reasonCode }),
      Date.now(),
      evaluationId,
    );
    this.db.run(
      `UPDATE ev_work SET next_due_at_ms = ? WHERE kind = 'EVALUATION' AND state = 'PENDING'
      AND evaluation_id IN (SELECT orchestrator_evaluation_id FROM ev_learning_attempts WHERE evaluation_id = ?)`,
      Date.now(),
      evaluationId,
    );
    this.db.run(
      `UPDATE ev_learning_attempts SET state = ?,reason_code = ?,revision = revision+1,updated_at_ms = ?
      WHERE evaluation_id = ? AND output_role = 'LEARNING_METHOD' AND state IN ('BUILDING','TRAINING')`,
      state === 'CANCELLED' ? 'CANCELLED' : state === 'INVALIDATED' ? 'INVALIDATED' : 'REJECTED',
      reasonCode,
      Date.now(),
      evaluationId,
    );
    this.db.run(
      `UPDATE ev_work SET state = 'FAILED',claim_token = NULL,lease_until_ms = NULL
      WHERE evaluation_id = ? AND kind = 'EVALUATION' AND state IN ('PENDING','CLAIMED')`,
      evaluationId,
    );
    if (state === 'INVALIDATED' || state === 'CANCELLED')
      this.db.run(
        `UPDATE ev_evaluations SET execution_binding_json = '{}'
      WHERE evaluation_id = ? AND target = 'LEARNING_METHOD_V1' AND state IN ('INVALIDATED','CANCELLED')`,
        evaluationId,
      );
  }

  capabilityGap(userId: string, gapId: string): CapabilityGap | null {
    const row = this.db.get<{ diagnosis_json: string | null; revision: number; generation: number; candidate_count: number; state: string }>(
      `SELECT gap.* FROM ev_capability_gaps AS gap JOIN ev_programme AS programme ON programme.programme_id = gap.programme_id
       WHERE programme.user_id = ? AND gap.gap_id = ?`,
      userId,
      gapId,
    );
    if (row?.diagnosis_json == null) return null;
    const gap = CapabilityGapSchema.parse(JSON.parse(row.diagnosis_json));
    if (gap.revision !== row.revision || gap.generation !== row.generation || gap.candidateCount !== row.candidate_count || gap.state !== row.state)
      throw new Error('CAPABILITY_GAP_STATE_CORRUPT');
    return gap;
  }

  capabilityGapForGoal(userId: string, problemId: string, goal: import('../../modules/cognition/problem-thread.js').ProblemSourceRef): CapabilityGap | null {
    const row = this.db.get<{ gap_id: string }>(
      `SELECT gap.gap_id FROM ev_capability_gaps AS gap
      JOIN ev_programme AS programme ON programme.programme_id = gap.programme_id
      WHERE programme.user_id = ? AND gap.diagnosis_json IS NOT NULL AND gap.orchestrator_evaluation_id IS NULL
        AND EXISTS (SELECT 1 FROM json_each(gap.diagnosis_json,'$.problemIds') AS problem WHERE problem.value = ?)
        AND EXISTS (SELECT 1 FROM json_each(gap.diagnosis_json,'$.goalEvidenceRefs') AS ref
          WHERE json_extract(ref.value,'$.sourceId') = ? AND json_extract(ref.value,'$.sourceRevisionId') = ?
            AND json_extract(ref.value,'$.evidenceSpanId') = ?)
      ORDER BY gap.updated_at_ms DESC, gap.gap_id LIMIT 1`,
      userId,
      problemId,
      goal.sourceId,
      goal.sourceRevisionId,
      goal.evidenceSpanId,
    );
    return row === undefined ? null : this.capabilityGap(userId, row.gap_id);
  }

  capabilityGapInputCurrent(gap: CapabilityGap): boolean {
    return gap.episodes.every(
      (episode) =>
        problemAssociationCurrent(this.db, episode.episodeId) &&
        this.db.get(
          `SELECT 1 FROM cg_problem_episodes AS episode
      JOIN cg_problem_threads AS problem ON problem.problem_id = episode.problem_id
      WHERE episode.association_valid = 1 AND episode.episode_id = ? AND episode.problem_id = ?
      AND episode.execution_id IS ? AND episode.revision = ? AND problem.user_id = ?`,
          episode.episodeId,
          episode.problemId,
          episode.executionId,
          episode.episodeRevision,
          gap.userId,
        ) !== undefined,
    );
  }

  saveCapabilityGap(raw: CapabilityGap, expectedRevision: number): void {
    const gap = CapabilityGapSchema.parse(raw);
    if (gap.revision !== expectedRevision + 1 || Buffer.byteLength(canonicalJson(gap)) > 32768) throw new Error('CAPABILITY_GAP_REVISION_CONFLICT');
    if (this.findProgramme(gap.userId)?.programmeId !== gap.programmeId) throw new Error('CAPABILITY_GAP_SCOPE_INVALID');
    this.transact(() => {
      const changed =
        expectedRevision === 0
          ? this.db.run(
              `INSERT INTO ev_capability_gaps (gap_id, programme_id, problem_class, revision, generation, candidate_count,
          state, diagnosis_json, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              gap.gapId,
              gap.programmeId,
              gap.problemClass,
              gap.revision,
              gap.generation,
              gap.candidateCount,
              gap.state,
              canonicalJson(gap),
              gap.createdAtMs,
              gap.updatedAtMs,
            )
          : this.db.run(
              `UPDATE ev_capability_gaps SET revision = ?, generation = ?, candidate_count = ?, state = ?, diagnosis_json = ?, updated_at_ms = ?
          WHERE gap_id = ? AND programme_id = ? AND revision = ?`,
              gap.revision,
              gap.generation,
              gap.candidateCount,
              gap.state,
              canonicalJson(gap),
              gap.updatedAtMs,
              gap.gapId,
              gap.programmeId,
              expectedRevision,
            );
      if (changed.changes !== 1) throw new Error('CAPABILITY_GAP_REVISION_CONFLICT');
      this.db.run('DELETE FROM ev_capability_gap_sources WHERE gap_id = ?', gap.gapId);
      const hashes = new Set([
        ...gap.episodes.flatMap((episode) => episode.independenceKeys.filter((key) => key.startsWith('source:')).map((key) => key.slice(7))),
        ...[...gap.goalEvidenceRefs, ...gap.episodes.flatMap((episode) => episode.evidenceRefs), ...gap.causes.flatMap((cause) => cause.evidenceRefs)].map(
          (ref) => createHash('sha256').update(ref.sourceId).digest('hex'),
        ),
      ]);
      for (const hash of hashes) this.db.run('INSERT INTO ev_capability_gap_sources (gap_id,source_hash) VALUES (?,?)', gap.gapId, hash);
      if (gap.state === 'EXHAUSTED')
        this.db.run(
          `UPDATE ev_programme SET capability_problem_seq = 0,capability_problem_id = '',
      capability_action_seq = 0,capability_action_id = '',next_due_at_ms = MIN(COALESCE(next_due_at_ms,?),?) WHERE programme_id = ?`,
          gap.updatedAtMs,
          gap.updatedAtMs,
          gap.programmeId,
        );
    });
  }

  capabilityCaseGroupSeen(datasetId: string, rootGroupId: string): boolean {
    return this.db.get('SELECT 1 FROM ev_capability_cases WHERE dataset_id = ? AND root_group_id = ? LIMIT 1', datasetId, rootGroupId) !== undefined;
  }

  freezeCapabilityProtocol(input: { readonly programmeId: string; readonly protocol: CapabilityProtocol; readonly cases: readonly CapabilityCase[] }): void {
    const protocol = CapabilityProtocolSchema.parse(input.protocol);
    const cases = input.cases.map((item) =>
      item.input.kind === 'SYNTHETIC_PAYLOAD'
        ? item
        : {
            ...item,
            rootGroupId: createHash('sha256')
              .update(canonicalJson(sourceCaseLineageHashes(item)))
              .digest('hex'),
          },
    );
    validateCapabilityCaseSplit(cases);
    if (Buffer.byteLength(canonicalJson(protocol)) > 16384 || input.cases.some((item) => item.datasetId !== protocol.datasetId))
      throw new Error('CAPABILITY_PROTOCOL_INVALID');
    this.transact(() => {
      const programme = this.db.get<{ user_id: string }>('SELECT user_id FROM ev_programme WHERE programme_id = ?', input.programmeId);
      const gap = programme === undefined ? null : this.capabilityGap(programme.user_id, protocol.gapId);
      if (
        !this.settings.read().canLearn ||
        gap === null ||
        gap.state !== 'READY' ||
        gap.nextStep !== 'BUILD_METHOD' ||
        gap.revision !== protocol.gapRevision ||
        gap.generation !== protocol.gapGeneration ||
        gap.candidateCount >= 3 ||
        protocol.candidateOrdinal !== gap.candidateCount + 1 ||
        gap.problemClass !== protocol.problemClass
      )
        throw new Error('CAPABILITY_GAP_NOT_BUILDABLE');
      if (!this.capabilityGapInputCurrent(gap)) throw new Error('CAPABILITY_LEARNING_GAP_REVISION_CONFLICT');
      if (this.openOfflineEvaluation(input.programmeId) !== null) throw new Error('CAPABILITY_LEARNING_BUSY');
      this.reserveEvaluationSlot();
      this.db.run(
        `INSERT INTO ev_evaluations (evaluation_id, programme_id, mode, intent, target, state, metric_version, valid_until_ms,
          restore_epoch, activation_precondition_json, execution_binding_json, input_validity_json, created_at_ms, updated_at_ms)
        VALUES (?, ?, 'OFFLINE', 'NEW_CANDIDATE', 'TASK_CAPABILITY_V1', 'PROPOSING', 'CAPABILITY_PROTOCOL_V1', ?, ?, '{}', ?, '{}', ?, ?)`,
        protocol.evaluationId,
        input.programmeId,
        protocol.validUntilMs,
        this.currentRestoreEpoch(),
        canonicalJson({ protocolId: protocol.evaluationId, runtimeDigest: protocol.runtimeDigest }),
        protocol.createdAtMs,
        protocol.createdAtMs,
      );
      const encoded = canonicalJson(protocol);
      this.db.run(
        `INSERT INTO ev_capability_protocols (evaluation_id, gap_id, gap_generation, candidate_ordinal, protocol_json, protocol_digest, content_state)
        VALUES (?, ?, ?, ?, ?, ?, 'AVAILABLE')`,
        protocol.evaluationId,
        gap.gapId,
        gap.generation,
        protocol.candidateOrdinal,
        encoded,
        createHash('sha256').update(encoded).digest('hex'),
      );
      for (const item of cases) this.insertCapabilityCase(protocol, item);
      for (const episode of gap.episodes)
        this.db.run(
          `INSERT OR IGNORE INTO ev_dependencies
        (evaluation_id,owner,ref_kind,ref_id,ref_generation) VALUES (?, 'CG', 'EPISODE', ?, ?)`,
          protocol.evaluationId,
          episode.episodeId,
          String(episode.episodeRevision),
        );
      this.saveCapabilityGap(
        {
          ...gap,
          revision: gap.revision + 1,
          candidateCount: gap.candidateCount + 1,
          factCutAtMs: protocol.candidateOrdinal === 1 ? protocol.createdAtMs : gap.factCutAtMs,
          updatedAtMs: protocol.createdAtMs,
        },
        gap.revision,
      );
    });
  }

  private insertCapabilityCase(protocol: CapabilityProtocol, item: CapabilityCase): void {
    const source = item.input;
    if (source.kind === 'SYNTHETIC_PAYLOAD') {
      try {
        JSON.parse(source.inputJson);
        ChangeAnalysisOracleSchema.parse(JSON.parse(source.oracleJson));
      } catch {
        throw new Error('CAPABILITY_CASE_INVALID');
      }
      if (
        Buffer.byteLength(source.inputJson) > 1024 * 1024 ||
        Buffer.byteLength(source.oracleJson) > 16384 ||
        createHash('sha256').update(source.oracleJson).digest('hex') !== source.oracleDigest
      )
        throw new Error('CAPABILITY_CASE_INVALID');
    } else {
      if (source.inputRefs.length < 1 || source.inputRefs.length > 20 || source.lineageRefs.length > 64 || !Number.isSafeInteger(source.cutAtMs))
        throw new Error('CAPABILITY_CASE_INVALID');
      if ([...source.inputRefs, ...source.lineageRefs, source.labelRef].some((ref) => !ProblemSourceRefSchema.safeParse(ref).success))
        throw new Error('CAPABILITY_CASE_INVALID');
      if ([...source.inputRefs, ...source.lineageRefs].some((ref) => ref.evidenceSpanId === source.labelRef.evidenceSpanId))
        throw new Error('CAPABILITY_CASE_LABEL_LEAK');
      if (this.capabilityEvidence === null) throw new Error('CAPABILITY_CASE_INPUT_UNAVAILABLE');
      const userId = this.db.get<{ user_id: string }>(
        `SELECT programme.user_id FROM ev_programme AS programme
          JOIN ev_evaluations AS evaluation ON evaluation.programme_id = programme.programme_id WHERE evaluation.evaluation_id = ?`,
        protocol.evaluationId,
      )!.user_id;
      readCapabilityCaseInput(this.capabilityEvidence, userId, canonicalJson(source.inputRefs), canonicalJson(source.lineageRefs), source.cutAtMs);
      for (const ref of [...source.inputRefs, ...source.lineageRefs, source.labelRef])
        this.db.run(
          `INSERT OR IGNORE INTO ev_dependencies
        (evaluation_id, owner, ref_kind, ref_id, ref_generation) VALUES (?, 'SE', 'SOURCE', ?, ?)`,
          protocol.evaluationId,
          ref.sourceId,
          ref.sourceRevisionId,
        );
    }
    this.db.run(
      `INSERT INTO ev_capability_cases (case_id, evaluation_id, dataset_id, root_group_id, family, condition_key, split, input_kind,
        input_json, input_refs_json, lineage_refs_json, cut_at_ms, oracle_json, oracle_digest, label_ref_json,
          root_lineage_hashes_json, content_state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'AVAILABLE')`,
      item.caseId,
      protocol.evaluationId,
      item.datasetId,
      item.rootGroupId,
      item.family,
      item.condition,
      item.split,
      source.kind,
      source.kind === 'SYNTHETIC_PAYLOAD' ? source.inputJson : null,
      source.kind === 'SOURCE_EVIDENCE_REF' ? canonicalJson(source.inputRefs) : null,
      source.kind === 'SOURCE_EVIDENCE_REF' ? canonicalJson(source.lineageRefs) : null,
      source.kind === 'SOURCE_EVIDENCE_REF' ? source.cutAtMs : null,
      source.kind === 'SYNTHETIC_PAYLOAD' ? source.oracleJson : null,
      source.kind === 'SYNTHETIC_PAYLOAD' ? source.oracleDigest : null,
      source.kind === 'SOURCE_EVIDENCE_REF' ? canonicalJson(source.labelRef) : null,
      canonicalJson(sourceCaseLineageHashes(item)),
    );
  }

  capabilityProtocol(evaluationId: string): CapabilityProtocol | null {
    const row = this.db.get<{ protocol_json: string; protocol_digest: string }>(
      `SELECT protocol.protocol_json, protocol.protocol_digest FROM ev_capability_protocols AS protocol
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = protocol.evaluation_id
       WHERE protocol.evaluation_id = ? AND protocol.content_state = 'AVAILABLE' AND evaluation.retention_class = 'MATERIALIZED'`,
      evaluationId,
    );
    if (row === undefined) return null;
    if (createHash('sha256').update(row.protocol_json).digest('hex') !== row.protocol_digest) throw new Error('CAPABILITY_PROTOCOL_CORRUPT');
    const protocol = CapabilityProtocolSchema.safeParse(JSON.parse(row.protocol_json));
    return protocol.success ? protocol.data : null;
  }

  capabilityEvaluationCandidate(evaluationId: string) {
    return (
      this.db.get<{ candidateId: string; learningAttemptId: string; userId: string; problemId: string }>(
        `SELECT evaluation.candidate_id AS candidateId, learning.learning_attempt_id AS learningAttemptId,
         learning.user_id AS userId, learning.problem_id AS problemId
       FROM ev_evaluations AS evaluation JOIN ev_learning_attempts AS learning ON learning.evaluation_id = evaluation.evaluation_id
       JOIN ev_capability_bodies AS body ON body.candidate_id = evaluation.candidate_id
       WHERE evaluation.evaluation_id = ? AND evaluation.state IN ('QUEUED','RUNNING') AND learning.state = 'PREVIEW_READY'
         AND body.content_state = 'AVAILABLE' AND evaluation.valid_until_ms > ? AND evaluation.restore_epoch = ?`,
        evaluationId,
        Date.now(),
        this.currentRestoreEpoch(),
      ) ?? null
    );
  }

  reserveCapabilityTrial(input: { evaluationId: string; caseId: string; arm: CapabilityArm; repeatIndex: number; executionId: string }) {
    return this.transact(() => {
      const protocol = this.capabilityProtocol(input.evaluationId);
      const candidate = this.capabilityEvaluationCandidate(input.evaluationId);
      const item = this.db.get<{ split: string; dataset_id: string; root_group_id: string }>(
        "SELECT split, dataset_id, root_group_id FROM ev_capability_cases WHERE case_id = ? AND evaluation_id = ? AND content_state = 'AVAILABLE'",
        input.caseId,
        input.evaluationId,
      );
      if (
        !this.settings.read().canLearn ||
        protocol === null ||
        candidate === null ||
        item === undefined ||
        (item.split === 'TRAINING' && input.arm !== 'C') ||
        (item.split === 'CONFIRMATION' && input.arm !== 'C') ||
        !Number.isInteger(input.repeatIndex) ||
        input.repeatIndex < 0 ||
        input.repeatIndex >= protocol.repeats[input.arm]
      )
        throw new Error('CAPABILITY_TRIAL_NOT_PERMITTED');
      const previous = this.db.get<{ trialId: string; permitId: string; executionId: string | null; methodRevisionId: string | null }>(
        `SELECT trial_id AS trialId, permit_id AS permitId, execution_id AS executionId, method_revision_id AS methodRevisionId
          FROM ev_capability_trial_results WHERE evaluation_id = ? AND case_id = ? AND arm = ? AND repeat_index = ?`,
        input.evaluationId,
        input.caseId,
        input.arm,
        input.repeatIndex,
      );
      const purpose = item.split === 'TRAINING' ? ('TRAIN' as const) : ('EVALUATE' as const);
      if (previous !== undefined) return { ...previous, purpose };
      // This commits with the permit before Action can read or dispatch any holdout input.
      this.db.run(
        `UPDATE ev_capability_cases SET consumption_state = 'CONSUMED', first_consumed_at_ms = ?
        WHERE dataset_id = ? AND root_group_id = ? AND split != 'TRAINING' AND consumption_state = 'UNSEEN'`,
        Date.now(),
        item.dataset_id,
        item.root_group_id,
      );
      const trialId = randomUUID(),
        permitId = randomUUID();
      const previousMethod =
        input.arm === 'A'
          ? (protocol.initialLibrary.find((item) => this.capabilityTrialMethod(item.revisionId)?.specification.problemClass === protocol.problemClass)
              ?.revisionId ?? null)
          : null;
      const methodRevisionId = input.arm === 'C' || input.arm === 'ABLATION' ? candidate.candidateId : previousMethod;
      this.db.run(
        `INSERT INTO ev_capability_trial_results (trial_id, evaluation_id, case_id, arm, repeat_index, permit_id,
        restore_epoch, method_revision_id, model_snapshot_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        trialId,
        input.evaluationId,
        input.caseId,
        input.arm,
        input.repeatIndex,
        permitId,
        this.currentRestoreEpoch(),
        methodRevisionId,
        canonicalJson(protocol.model),
        Date.now(),
      );
      this.db.run(
        "UPDATE ev_evaluations SET state = 'RUNNING', revision = revision + 1, updated_at_ms = ? WHERE evaluation_id = ? AND state = 'QUEUED'",
        Date.now(),
        input.evaluationId,
      );
      return { trialId, permitId, executionId: null, methodRevisionId, purpose };
    });
  }

  bindCapabilityTrial(trialId: string, executionId: string): void {
    if (this.db.run('UPDATE ev_capability_trial_results SET execution_id = ? WHERE trial_id = ? AND execution_id IS NULL', executionId, trialId).changes !== 1)
      throw new Error('CAPABILITY_TRIAL_BINDING_CONFLICT');
  }

  capabilityTrialBinding(permitId: string, executionId: string, userId: string) {
    const row = this.db.get<{
      trialId: string;
      evaluationId: string;
      caseId: string;
      arm: CapabilityArm;
      restoreEpoch: number;
      methodRevisionId: string | null;
      temporaryMethodJson: string | null;
      modelSnapshotJson: string;
      inputKind: string;
      inputJson: string | null;
      inputRefsJson: string | null;
      lineageRefsJson: string | null;
      cutAtMs: number | null;
      learningAttemptId: string;
      validUntilMs: number;
      runtimeDigest: string;
      schemaVersion: number | null;
      selectorVersion: string;
      promptVersion: string;
      referenceTime: number;
    }>(
      `SELECT trial.trial_id AS trialId, trial.evaluation_id AS evaluationId, trial.case_id AS caseId, trial.arm,
        trial.restore_epoch AS restoreEpoch, trial.method_revision_id AS methodRevisionId, trial.temporary_method_json AS temporaryMethodJson,
        trial.model_snapshot_json AS modelSnapshotJson, cases.input_kind AS inputKind, cases.input_json AS inputJson,
        cases.input_refs_json AS inputRefsJson, cases.lineage_refs_json AS lineageRefsJson, cases.cut_at_ms AS cutAtMs,
        learning.learning_attempt_id AS learningAttemptId, evaluation.valid_until_ms AS validUntilMs,
        json_extract(protocol.protocol_json,'$.runtimeDigest') AS runtimeDigest, json_extract(protocol.protocol_json,'$.schemaVersion') AS schemaVersion,
        json_extract(protocol.protocol_json,'$.selectorVersion') AS selectorVersion, json_extract(protocol.protocol_json,'$.promptVersion') AS promptVersion,
        json_extract(protocol.protocol_json,'$.createdAtMs') AS referenceTime
      FROM ev_capability_trial_results AS trial JOIN ac_executions AS execution ON execution.execution_id = trial.execution_id
      JOIN ev_capability_cases AS cases ON cases.case_id = trial.case_id
      JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id
      JOIN ev_capability_protocols AS protocol ON protocol.evaluation_id = trial.evaluation_id
      JOIN ev_learning_attempts AS learning ON learning.evaluation_id = evaluation.evaluation_id
      WHERE trial.permit_id = ? AND trial.execution_id = ? AND execution.experiment_permit_id = trial.permit_id
        AND ((execution.purpose = 'TRAIN' AND cases.split = 'TRAINING') OR (execution.purpose = 'EVALUATE' AND cases.split != 'TRAINING'))
        AND execution.user_id = ? AND execution.state IN ('ACCEPTED','RUNNING') AND cases.content_state = 'AVAILABLE'
        AND (cases.split = 'TRAINING' OR cases.consumption_state = 'CONSUMED') AND evaluation.state = 'RUNNING'
        AND evaluation.retention_class = 'MATERIALIZED' AND trial.score_json IS NULL`,
      permitId,
      executionId,
      userId,
    );
    return row ?? null;
  }

  capabilityTrialMethod(revisionId: string) {
    const row = this.db.get<{ manifest_json: string; manifest_digest: string }>(
      "SELECT manifest_json, manifest_digest FROM ev_capability_bodies WHERE revision_id = ? AND content_state = 'AVAILABLE'",
      revisionId,
    );
    if (row === undefined) return null;
    try {
      const revision = CapabilityRevisionSchema.parse(JSON.parse(row.manifest_json));
      return capabilityDigest(revision) === row.manifest_digest ? revision : null;
    } catch {
      return null;
    }
  }

  saveTemporaryCapabilityMethod(executionId: string, revision: import('../../modules/evolution/capability-revision.js').CapabilityRevision): void {
    const encoded = canonicalJson(CapabilityRevisionSchema.parse(revision));
    if (!capabilityRevisionWithinLimits(revision)) throw new Error('CAPABILITY_TEMPORARY_METHOD_TOO_LARGE');
    if (
      this.db.run(
        `UPDATE ev_capability_trial_results SET temporary_method_json = ? WHERE execution_id = ?
      AND arm = 'B' AND temporary_method_json IS NULL AND score_json IS NULL`,
        encoded,
        executionId,
      ).changes !== 1
    )
      throw new Error('CAPABILITY_TEMPORARY_METHOD_CONFLICT');
  }
}
