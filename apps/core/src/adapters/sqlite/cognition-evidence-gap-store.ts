import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  EvidenceGapRecordSchema,
  EvidenceGapStateSchema,
  type EvidenceGapRecord,
  type EvidenceGapState,
} from '../../modules/cognition/evidence-gap-contract.js';
import { evidenceGapIdentity } from '../../modules/cognition/evidence-gap-digest.js';
import { ApplicabilityProfileSchema } from '../../modules/cognition/cognition-domain-contract.js';
import { JudgmentStandardPayloadV1Schema } from '../../modules/cognition/judgment-standard-contract.js';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import type { SqliteDatabase } from './database.js';

interface EvidenceGapRow {
  gap_id: string;
  judgment_revision_id: string;
  requirement_ordinal: number;
  requirement_json: string;
  applicability_json: string;
  state: string;
  source_cut_digest: string;
  causal_root_ref: string;
  generation: number;
  created_at_ms: number;
  updated_at_ms: number;
}

export class CognitionEvidenceGapConflict extends Error {
  readonly code = 'EVIDENCE_GAP_CONFLICT';
}

/** Cognition-owned persistence adapter for the P5-02 local gap algebra. */
export class SqliteCognitionEvidenceGapStore {
  constructor(private readonly db: SqliteDatabase) {}

  ensureStandardRequirement(input: {
    readonly judgmentRevisionId: string;
    readonly requirementOrdinal: number;
    readonly requirement: EvidenceGapRecord['requirement'];
    readonly applicability: EvidenceGapRecord['applicability'];
    readonly sourceCutDigest: string;
    readonly causalRootRef: string;
    readonly createdAtMs: number;
  }): EvidenceGapRecord {
    const target = {
      kind: 'STANDARD_REQUIREMENT' as const,
      judgmentRevisionId: z.string().min(1).parse(input.judgmentRevisionId),
      requirementOrdinal: z.number().int().nonnegative().parse(input.requirementOrdinal),
    };
    const requirement = JudgmentStandardPayloadV1Schema.shape.evidenceRequirements.element.parse(input.requirement);
    const applicability = ApplicabilityProfileSchema.parse(input.applicability);
    const identity = evidenceGapIdentity({ target, requirement, applicability, causalRootRef: input.causalRootRef });
    const existing = this.findByTarget(target.judgmentRevisionId, target.requirementOrdinal);
    if (existing !== null) {
      const currentIdentity = evidenceGapIdentity({
        target: existing.target,
        requirement: existing.requirement,
        applicability: existing.applicability,
        causalRootRef: existing.causalRootRef,
      });
      if (currentIdentity !== identity || existing.sourceCutDigest !== input.sourceCutDigest) throw new CognitionEvidenceGapConflict();
      return existing;
    }
    const gapId = randomUUID();
    const result = this.db.run(
      `INSERT INTO cg_evidence_gaps (
         gap_id, gap_identity, target_kind, judgment_revision_id,
         requirement_ordinal, requirement_json, applicability_json, state,
         source_cut_digest, causal_root_ref, generation, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'STANDARD_REQUIREMENT', ?, ?, ?, ?, 'OPEN', ?, ?, 1, ?, ?)`,
      gapId,
      identity,
      target.judgmentRevisionId,
      target.requirementOrdinal,
      JSON.stringify(requirement),
      JSON.stringify(applicability),
      z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .parse(input.sourceCutDigest),
      z.string().min(1).max(512).parse(input.causalRootRef),
      input.createdAtMs,
      input.createdAtMs,
    );
    if (result.changes !== 1) throw new CognitionStateCorrupt();
    return this.require(gapId);
  }

  listForJudgmentRevision(judgmentRevisionId: string): readonly EvidenceGapRecord[] {
    return this.db
      .all<EvidenceGapRow>('SELECT * FROM cg_evidence_gaps WHERE judgment_revision_id = ? ORDER BY requirement_ordinal', judgmentRevisionId)
      .map((row) => this.decode(row));
  }

  transition(input: {
    readonly gapId: string;
    readonly expectedGeneration: number;
    readonly state: Exclude<EvidenceGapState, 'OPEN'>;
    readonly sourceCutDigest: string;
    readonly updatedAtMs: number;
  }): EvidenceGapRecord {
    const state = EvidenceGapStateSchema.exclude(['OPEN']).parse(input.state);
    const digest = z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .parse(input.sourceCutDigest);
    return this.db.transaction(() => {
      const current = this.find(input.gapId);
      const allowed =
        current?.state === 'OPEN'
          ? ['PARTIALLY_ADDRESSED', 'ADDRESSED', 'INVALIDATED']
          : current?.state === 'PARTIALLY_ADDRESSED'
            ? ['PARTIALLY_ADDRESSED', 'ADDRESSED', 'INVALIDATED']
            : current?.state === 'ADDRESSED'
              ? ['INVALIDATED']
              : [];
      if (current?.generation !== input.expectedGeneration || !allowed.includes(state) || (state !== 'INVALIDATED' && current.sourceCutDigest === digest))
        throw new CognitionEvidenceGapConflict();
      const changed = this.db.run(
        `UPDATE cg_evidence_gaps
         SET state = ?, source_cut_digest = ?, generation = generation + 1, updated_at_ms = ?
         WHERE gap_id = ? AND generation = ?`,
        state,
        digest,
        input.updatedAtMs,
        input.gapId,
        input.expectedGeneration,
      ).changes;
      if (changed !== 1) throw new CognitionEvidenceGapConflict();
      return this.require(input.gapId);
    });
  }

  reopen(input: {
    readonly gapId: string;
    readonly expectedGeneration: number;
    readonly sourceCutDigest: string;
    readonly updatedAtMs: number;
  }): EvidenceGapRecord {
    const digest = z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .parse(input.sourceCutDigest);
    const changed = this.db.run(
      `UPDATE cg_evidence_gaps
       SET state = 'OPEN', source_cut_digest = ?, generation = generation + 1, updated_at_ms = ?
       WHERE gap_id = ? AND generation = ? AND state <> 'INVALIDATED' AND source_cut_digest <> ?`,
      digest,
      input.updatedAtMs,
      input.gapId,
      input.expectedGeneration,
      digest,
    ).changes;
    if (changed !== 1) throw new CognitionEvidenceGapConflict();
    return this.require(input.gapId);
  }

  private findByTarget(judgmentRevisionId: string, requirementOrdinal: number): EvidenceGapRecord | null {
    const row = this.db.get<EvidenceGapRow>(
      'SELECT * FROM cg_evidence_gaps WHERE judgment_revision_id = ? AND requirement_ordinal = ?',
      judgmentRevisionId,
      requirementOrdinal,
    );
    return row === undefined ? null : this.decode(row);
  }

  private require(gapId: string): EvidenceGapRecord {
    const gap = this.find(gapId);
    if (gap === null) throw new CognitionStateCorrupt();
    return gap;
  }

  private find(gapId: string): EvidenceGapRecord | null {
    const row = this.db.get<EvidenceGapRow>('SELECT * FROM cg_evidence_gaps WHERE gap_id = ?', gapId);
    return row === undefined ? null : this.decode(row);
  }

  private decode(row: EvidenceGapRow): EvidenceGapRecord {
    const parsed = EvidenceGapRecordSchema.safeParse({
      gapId: row.gap_id,
      target: {
        kind: 'STANDARD_REQUIREMENT',
        judgmentRevisionId: row.judgment_revision_id,
        requirementOrdinal: row.requirement_ordinal,
      },
      requirement: JSON.parse(row.requirement_json),
      applicability: JSON.parse(row.applicability_json),
      state: row.state,
      sourceCutDigest: row.source_cut_digest,
      causalRootRef: row.causal_root_ref,
      generation: row.generation,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
    });
    if (!parsed.success) throw new CognitionStateCorrupt();
    return parsed.data;
  }
}
