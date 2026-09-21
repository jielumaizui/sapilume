import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { canonicalJudgmentStandardPayloadV1, JudgmentStandardPayloadV1Schema } from './judgment-standard-contract.js';

export function judgmentStandardPayloadDigest(input: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalJudgmentStandardPayloadV1(input)), 'utf8')
    .digest('hex');
}

export function judgmentStandardProposalSemanticDigest(input: {
  readonly payload: unknown;
  readonly authorEvidenceSpanId: string | null;
  readonly applicabilityEvidenceSpanIds: readonly string[];
}): string {
  const applicabilityEvidenceSpanIds = z.array(z.string().min(1)).max(16).parse(input.applicabilityEvidenceSpanIds);
  if (new Set(applicabilityEvidenceSpanIds).size !== applicabilityEvidenceSpanIds.length) throw new Error('duplicate applicability evidence span');
  return createHash('sha256')
    .update(
      canonicalJsonScj1({
        payload: JudgmentStandardPayloadV1Schema.parse(input.payload),
        authorEvidenceSpanId: input.authorEvidenceSpanId === null ? null : z.string().min(1).parse(input.authorEvidenceSpanId),
        applicabilityEvidenceSpanIds: [...applicabilityEvidenceSpanIds].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right))),
      }),
      'utf8',
    )
    .digest('hex');
}
