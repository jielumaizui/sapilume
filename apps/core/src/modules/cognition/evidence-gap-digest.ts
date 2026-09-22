import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { ApplicabilityProfileSchema } from './cognition-domain-contract.js';
import {
  EvidenceGapTargetSchema,
  type EvidenceGapRecord,
  type EvidenceGapSourceCutRef,
  type StandardRequirementGapTarget,
  type ReviewFindingItemGapTarget,
} from './evidence-gap-contract.js';
import { JudgmentStandardPayloadV1Schema } from './judgment-standard-contract.js';

/** Content-free digest of one ordered eligible SourceRevision/EvidenceSpan cut. */
export function evidenceGapSourceCutDigest(refs: readonly EvidenceGapSourceCutRef[]): string {
  const ordered = refs
    .map((ref) => ({
      sourceRevisionId: z.string().min(1).parse(ref.sourceRevisionId),
      evidenceSpanId: z.string().min(1).parse(ref.evidenceSpanId),
      sourceGeneration: z.number().int().min(1).parse(ref.sourceGeneration),
    }))
    .sort(
      (left, right) =>
        Buffer.compare(Buffer.from(left.sourceRevisionId), Buffer.from(right.sourceRevisionId)) ||
        Buffer.compare(Buffer.from(left.evidenceSpanId), Buffer.from(right.evidenceSpanId)) ||
        left.sourceGeneration - right.sourceGeneration,
    );
  return createHash('sha256').update(canonicalJsonScj1(ordered), 'utf8').digest('hex');
}

export function evidenceGapIdentity(input: {
  readonly target: StandardRequirementGapTarget | ReviewFindingItemGapTarget;
  readonly requirement: EvidenceGapRecord['requirement'];
  readonly applicability: EvidenceGapRecord['applicability'];
  readonly causalRootRef: string;
}): string {
  return createHash('sha256')
    .update(
      canonicalJsonScj1({
        target: EvidenceGapTargetSchema.parse(input.target),
        requirement: JudgmentStandardPayloadV1Schema.shape.evidenceRequirements.element.parse(input.requirement),
        applicability: ApplicabilityProfileSchema.parse(input.applicability),
        causalRootRef: z.string().min(1).max(512).parse(input.causalRootRef),
      }),
      'utf8',
    )
    .digest('hex');
}
