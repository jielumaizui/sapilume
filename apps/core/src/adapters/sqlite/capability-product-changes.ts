import { createHash, randomUUID } from 'node:crypto';
import type { FrozenInputCut } from '../../modules/action/action-persistence-port.js';
import type { LearningAttempt } from '../../modules/evolution/capability-learning-contract.js';
import {
  type ProductChangeContinuation,
  type ProductChangeProposal,
  ProductChangeProposalSchema,
  ProductChangeViewSchema,
} from '../../modules/evolution/product-change-proposal.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { SqliteDatabase } from './database.js';
import type { SqliteEvolutionRepository } from './evolution-repository.js';

/** Product proposals stay in EV's existing candidate record; they have no executable body or activation slot. */
export class SqliteCapabilityProductChanges {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly evolution: SqliteEvolutionRepository,
  ) {}
  publish(attempt: LearningAttempt, proposal: ProductChangeProposal): void {
    const candidateId = randomUUID(),
      nowMs = Date.now();
    const evidenceRefs = proposal.evidenceAliases.map((alias) => {
      const ref = attempt.inputCut.refs[Number(alias.slice(1))];
      if (ref === undefined) throw new Error('CAPABILITY_PRODUCT_CHANGE_EVIDENCE_INVALID');
      return { sourceId: ref.sourceId, sourceRevisionId: ref.sourceRevisionId, evidenceSpanId: ref.evidenceSpanId };
    });
    const bundle = canonicalJsonScj1({ kind: 'PRODUCT_CHANGE_V1', proposal: ProductChangeProposalSchema.parse(proposal), evidenceRefs });
    if (Buffer.byteLength(bundle) > 8192) throw new Error('CAPABILITY_PRODUCT_CHANGE_EVIDENCE_INVALID');
    this.evolution.reserveCandidateSlot();
    this.db.run(
      `INSERT INTO ev_candidates(candidate_id,programme_id,parent_candidate_id,target,bundle_json,payload_digest,
      training_evaluation_id,learning_attempt_id,prediction_json,rationale_code,binding_json,producer_version,created_at_ms,proposal_expires_at_ms)
      VALUES(?,?,NULL,'TASK_CAPABILITY_V1',?,?,NULL,?,'{}','REQUIRES_PRODUCT_CHANGE',?,'PRODUCT_CHANGE_V1',?,?)`,
      candidateId,
      attempt.programmeId,
      bundle,
      createHash('sha256').update(bundle).digest('hex'),
      attempt.learningAttemptId,
      canonicalJsonScj1(attempt.modelSnapshot),
      nowMs,
      nowMs + 7 * 86400000,
    );
    this.db.run('UPDATE ev_learning_attempts SET candidate_id = ? WHERE learning_attempt_id = ?', candidateId, attempt.learningAttemptId);
  }
  read(attempt: LearningAttempt) {
    if (attempt.state !== 'REJECTED' || attempt.reasonCode !== 'REQUIRES_PRODUCT_CHANGE' || attempt.candidateId === null) return null;
    if (
      this.db.get(
        `SELECT 1 FROM ev_learning_source_refs AS ref LEFT JOIN se_sources AS source ON source.source_id = ref.source_id
      WHERE ref.learning_attempt_id = ? AND (source.source_id IS NULL OR source.lifecycle_state != 'ACTIVE'
        OR source.source_generation != ref.source_generation) LIMIT 1`,
        attempt.learningAttemptId,
      ) !== undefined
    )
      return null;
    const row = this.db.get<{ bundle_json: string; binding_json: string }>(
      `SELECT bundle_json,binding_json FROM ev_candidates
      WHERE candidate_id = ? AND learning_attempt_id = ? AND proposal_expires_at_ms > ?
      AND json_extract(bundle_json,'$.kind') = 'PRODUCT_CHANGE_V1'`,
      attempt.candidateId,
      attempt.learningAttemptId,
      Date.now(),
    );
    if (row === undefined) return null;
    const binding = JSON.parse(row.binding_json) as { productChangeResult?: ProductChangeContinuation };
    const { kind: _kind, ...bundle } = JSON.parse(row.bundle_json);
    return ProductChangeViewSchema.parse({
      ...bundle,
      candidateId: attempt.candidateId,
      continuation: binding.productChangeResult ?? null,
      qualification: 'UNQUALIFIED',
    });
  }
  link(attempt: LearningAttempt, input: ProductChangeContinuation, refs: FrozenInputCut['refs']): void {
    const view = this.read(attempt);
    if (view === null) throw new Error('CAPABILITY_PRODUCT_CHANGE_UNAVAILABLE');
    if (view.continuation?.requestId === input.requestId) {
      if (canonicalJsonScj1(view.continuation) !== canonicalJsonScj1(input)) throw new Error('CAPABILITY_PRODUCT_CHANGE_REQUEST_CONFLICT');
      return;
    }
    if (attempt.revision !== input.expectedRevision) throw new Error('CAPABILITY_PRODUCT_CHANGE_REVISION_CONFLICT');
    for (const ref of view.continuation?.validationRefs ?? []) {
      if (!attempt.lineageRefs.some((original) => original.evidenceSpanId === ref.evidenceSpanId))
        this.db.run(
          'DELETE FROM ev_learning_source_refs WHERE learning_attempt_id = ? AND evidence_span_id = ?',
          attempt.learningAttemptId,
          ref.evidenceSpanId,
        );
    }
    let ordinal = this.db.get<{ n: number }>(
      'SELECT COALESCE(MAX(ordinal),-1)+1 AS n FROM ev_learning_source_refs WHERE learning_attempt_id = ?',
      attempt.learningAttemptId,
    )!.n;
    for (const ref of refs) {
      if (
        this.db.get(
          'SELECT 1 FROM ev_learning_source_refs WHERE learning_attempt_id = ? AND evidence_span_id = ?',
          attempt.learningAttemptId,
          ref.evidenceSpanId,
        ) !== undefined
      )
        continue;
      if (ordinal > 63) throw new Error('CAPABILITY_PRODUCT_CHANGE_EVIDENCE_LIMIT');
      this.db.run(
        'INSERT INTO ev_learning_source_refs VALUES(?,?,?,?,?,?)',
        attempt.learningAttemptId,
        ref.sourceId,
        ref.sourceRevisionId,
        ref.evidenceSpanId,
        ref.sourceGeneration,
        ordinal++,
      );
    }
    this.db.run(
      "UPDATE ev_candidates SET binding_json = json_set(binding_json,'$.productChangeResult',json(?)) WHERE candidate_id = ?",
      canonicalJsonScj1(input),
      attempt.candidateId,
    );
    if (
      this.db.run(
        'UPDATE ev_learning_attempts SET revision = revision+1,updated_at_ms = ? WHERE learning_attempt_id = ? AND revision = ?',
        Date.now(),
        attempt.learningAttemptId,
        input.expectedRevision,
      ).changes !== 1
    )
      throw new Error('CAPABILITY_PRODUCT_CHANGE_REVISION_CONFLICT');
  }
  clear(candidateId: string | null): void {
    this.db.run(
      `UPDATE ev_candidates SET bundle_json = '{"kind":"CLEARED_PRODUCT_CHANGE"}',
      binding_json = json_remove(binding_json,'$.productChangeResult') WHERE candidate_id = ? AND json_extract(bundle_json,'$.kind') = 'PRODUCT_CHANGE_V1'`,
      candidateId,
    );
  }
  retire(nowMs: number): number {
    const rows = this.db.all<{ candidate_id: string; learning_attempt_id: string }>(
      `SELECT candidate_id,learning_attempt_id FROM ev_candidates
      WHERE proposal_expires_at_ms <= ? AND json_extract(bundle_json,'$.kind') = 'PRODUCT_CHANGE_V1' ORDER BY proposal_expires_at_ms,candidate_id LIMIT 25`,
      nowMs,
    );
    for (const row of rows) {
      this.clear(row.candidate_id);
      this.db.run(
        `UPDATE ev_learning_attempts SET state = 'INVALIDATED',reason_code = 'PRODUCT_CHANGE_EXPIRED',explanation = NULL,
        revision = revision+1,updated_at_ms = ? WHERE learning_attempt_id = ?`,
        nowMs,
        row.learning_attempt_id,
      );
    }
    return rows.length;
  }
}
