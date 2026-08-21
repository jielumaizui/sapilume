import { z } from 'zod';
import {
  COGNITION_CONSOLIDATION_MAX_CUTS_PER_EPISODE,
  COGNITION_CONSOLIDATION_MAX_DENIED_AGENTS,
  COGNITION_CONSOLIDATION_MAX_HEADS,
  COGNITION_CONSOLIDATION_MAX_SPANS,
  COGNITION_CONSOLIDATION_MIN_HEADS,
  ConsolidationCutJsonSchema,
  type CognitionConsolidationCutPlan,
  type CognitionConsolidationCutRecord,
} from '../../modules/cognition/cognition-consolidation-contract.js';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import { AllowedInfluenceSchema } from '../../modules/cognition/cognition-domain-contract.js';
import type { SqliteDatabase } from './database.js';

const StoredCutSchema = ConsolidationCutJsonSchema.extend({
  cutId: z.string().min(1),
  operationId: z.string().min(1),
  episodeId: z.string().min(1),
  subjectKey: z.string().min(1),
  cutSeq: z.number().int().min(1),
  cutDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  createdAtMs: z.number().int().nonnegative(),
}).strict();

interface CandidateHead {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly allowedInfluence: readonly string[];
  readonly evidenceSpanRefs: readonly {
    evidenceSpanId: string;
    sourceRevisionId: string;
    sourceId: string;
  }[];
}

/** Immutable consolidation-cut persistence inside the Cognition SQLite owner. */
export class CognitionConsolidationRepository {
  constructor(private readonly db: SqliteDatabase) {}

  planCuts(episodeId: string, subjectKey: string): readonly CognitionConsolidationCutPlan[] {
    const heads = this.candidateHeads(episodeId, subjectKey);
    const chunks: CandidateHead[][] = [];
    let chunk: CandidateHead[] = [];
    let spanIds = new Set<string>();
    for (const head of heads) {
      if (head.evidenceSpanRefs.length > COGNITION_CONSOLIDATION_MAX_SPANS) continue;
      const combined = new Set([...spanIds, ...head.evidenceSpanRefs.map((ref) => ref.evidenceSpanId)]);
      if (chunk.length >= COGNITION_CONSOLIDATION_MAX_HEADS || combined.size > COGNITION_CONSOLIDATION_MAX_SPANS) {
        if (chunk.length >= COGNITION_CONSOLIDATION_MIN_HEADS) chunks.push(chunk);
        if (chunks.length >= COGNITION_CONSOLIDATION_MAX_CUTS_PER_EPISODE) break;
        chunk = [];
        spanIds = new Set();
      }
      chunk.push(head);
      for (const ref of head.evidenceSpanRefs) spanIds.add(ref.evidenceSpanId);
    }
    if (chunks.length < COGNITION_CONSOLIDATION_MAX_CUTS_PER_EPISODE && chunk.length >= COGNITION_CONSOLIDATION_MIN_HEADS) chunks.push(chunk);
    const plans = chunks.flatMap((items) => {
      const influence = this.intersectInfluence(items);
      if (influence.length === 0) return [];
      const cognitionIds = items.map((item) => item.cognitionId);
      const deniedAgentIds = this.deniedAgentsForCognitions(cognitionIds);
      if (deniedAgentIds.length > COGNITION_CONSOLIDATION_MAX_DENIED_AGENTS) return [];
      return [
        {
          episodeId,
          subjectKey,
          cutSeq: 0,
          inputRevisionIds: items.map((item) => item.revisionId),
          evidenceSpanRefs: this.uniqueRefs(items),
          allowedInfluence: influence,
          deniedAgentIds,
        },
      ];
    });
    return plans.map((plan, index) => ({ ...plan, cutSeq: index + 1 }));
  }

  insert(record: CognitionConsolidationCutRecord): void {
    if (
      this.db.run(
        `INSERT INTO cg_consolidation_cuts
         (cut_id, operation_id, episode_id, subject_key, cut_seq, cut_digest,
          input_revision_ids_json, evidence_span_refs_json, allowed_influence_json,
          denied_agent_ids_json, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.cutId,
        record.operationId,
        record.episodeId,
        record.subjectKey,
        record.cutSeq,
        record.cutDigest,
        JSON.stringify(record.inputRevisionIds),
        JSON.stringify(record.evidenceSpanRefs),
        JSON.stringify(record.allowedInfluence),
        JSON.stringify(record.deniedAgentIds),
        record.createdAtMs,
      ).changes !== 1
    )
      throw new CognitionStateCorrupt();
  }

  get(operationId: string): CognitionConsolidationCutRecord | null {
    const row = this.db.get<{
      cut_id: string;
      operation_id: string;
      episode_id: string;
      subject_key: string;
      cut_seq: number;
      cut_digest: string;
      input_revision_ids_json: string;
      evidence_span_refs_json: string;
      allowed_influence_json: string;
      denied_agent_ids_json: string;
      created_at_ms: number;
    }>('SELECT * FROM cg_consolidation_cuts WHERE operation_id = ?', operationId);
    if (row === undefined) return null;
    const parsed = StoredCutSchema.safeParse({
      cutId: row.cut_id,
      operationId: row.operation_id,
      episodeId: row.episode_id,
      subjectKey: row.subject_key,
      cutSeq: row.cut_seq,
      cutDigest: row.cut_digest,
      inputRevisionIds: JSON.parse(row.input_revision_ids_json),
      evidenceSpanRefs: JSON.parse(row.evidence_span_refs_json),
      allowedInfluence: JSON.parse(row.allowed_influence_json),
      deniedAgentIds: JSON.parse(row.denied_agent_ids_json),
      createdAtMs: row.created_at_ms,
    });
    if (!parsed.success) throw new CognitionStateCorrupt();
    return parsed.data;
  }

  currentDeniedAgents(inputRevisionIds: readonly string[]): readonly string[] {
    if (inputRevisionIds.length === 0) return [];
    const placeholders = inputRevisionIds.map(() => '?').join(', ');
    return this.db
      .all<{ agent_registration_id: string }>(
        `SELECT DISTINCT exception.agent_registration_id
       FROM cg_revisions AS revision
       JOIN cg_delivery_exceptions AS exception
         ON exception.cognition_id = revision.cognition_id AND exception.decision = 'DENY'
       WHERE revision.cognitive_revision_id IN (${placeholders})
       ORDER BY exception.agent_registration_id`,
        ...inputRevisionIds,
      )
      .map((row) => row.agent_registration_id);
  }

  applyDeniedAgents(cognitionId: string, agentRegistrationIds: readonly string[], userId: string, nowMs: number): void {
    for (const agentId of new Set(agentRegistrationIds)) {
      this.db.run(
        `INSERT INTO cg_delivery_exceptions
           (cognition_id, agent_registration_id, decision, authorized_by_user_id,
            created_at_ms, updated_at_ms)
         VALUES (?, ?, 'DENY', ?, ?, ?)
         ON CONFLICT(cognition_id, agent_registration_id) DO UPDATE SET
           decision = 'DENY', authorized_by_user_id = excluded.authorized_by_user_id,
           updated_at_ms = excluded.updated_at_ms`,
        cognitionId,
        agentId,
        userId,
        nowMs,
        nowMs,
      );
    }
  }

  private candidateHeads(episodeId: string, subjectKey: string): CandidateHead[] {
    return this.db
      .all<{
        revision_id: string;
        cognition_id: string;
        allowed_influence_json: string;
      }>(
        `SELECT DISTINCT cognition.current_revision_id AS revision_id,
              cognition.cognition_id, revision.allowed_influence_json
       FROM cg_coverage_segments AS segment
       JOIN cg_proposals AS proposal ON proposal.operation_id = segment.operation_id
       JOIN cg_cognitions AS cognition ON cognition.cognition_id = proposal.cognition_id
       JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = cognition.current_revision_id
       WHERE segment.episode_id = ? AND segment.subject_key = ?
         AND proposal.disposition = 'COMMITTED'
         AND cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
       ORDER BY cognition.current_revision_id`,
        episodeId,
        subjectKey,
      )
      .map((row) => {
        const influence = z.array(AllowedInfluenceSchema).safeParse(JSON.parse(row.allowed_influence_json));
        if (!influence.success) throw new CognitionStateCorrupt();
        return {
          revisionId: row.revision_id,
          cognitionId: row.cognition_id,
          allowedInfluence: influence.data,
          evidenceSpanRefs: this.evidenceRefs(row.revision_id),
        };
      })
      .filter((head) => head.evidenceSpanRefs.length > 0);
  }

  private evidenceRefs(revisionId: string): CandidateHead['evidenceSpanRefs'] {
    return this.db
      .all<{
        evidence_span_id: string;
        source_revision_id: string;
        source_id: string;
      }>(
        `SELECT link.evidence_span_id, link.source_revision_id, source.source_id
       FROM cg_revision_evidence AS link
       JOIN se_source_revisions AS source
         ON source.source_revision_id = link.source_revision_id
       WHERE link.cognitive_revision_id = ? AND link.link_role = 'BASIS'
       ORDER BY link.ordinal, link.evidence_span_id`,
        revisionId,
      )
      .map((row) => ({
        evidenceSpanId: row.evidence_span_id,
        sourceRevisionId: row.source_revision_id,
        sourceId: row.source_id,
      }));
  }

  private intersectInfluence(items: readonly CandidateHead[]): readonly ('RETRIEVAL' | 'EXPRESSION' | 'REASONING' | 'PLANNING' | 'EVOLUTION_INPUT')[] {
    const [first, ...rest] = items;
    if (first === undefined) return [];
    return first.allowedInfluence.filter((value) => rest.every((item) => item.allowedInfluence.includes(value))) as readonly (
      | 'RETRIEVAL'
      | 'EXPRESSION'
      | 'REASONING'
      | 'PLANNING'
      | 'EVOLUTION_INPUT'
    )[];
  }

  private uniqueRefs(items: readonly CandidateHead[]): CandidateHead['evidenceSpanRefs'] {
    const byId = new Map<string, CandidateHead['evidenceSpanRefs'][number]>();
    for (const item of items) {
      for (const ref of item.evidenceSpanRefs) byId.set(ref.evidenceSpanId, ref);
    }
    return [...byId.values()];
  }

  private deniedAgentsForCognitions(cognitionIds: readonly string[]): readonly string[] {
    if (cognitionIds.length === 0) return [];
    const placeholders = cognitionIds.map(() => '?').join(', ');
    return this.db
      .all<{ agent_registration_id: string }>(
        `SELECT DISTINCT agent_registration_id FROM cg_delivery_exceptions
       WHERE cognition_id IN (${placeholders}) AND decision = 'DENY'
       ORDER BY agent_registration_id`,
        ...cognitionIds,
      )
      .map((row) => row.agent_registration_id);
  }
}
