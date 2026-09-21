import { TemporalValiditySchema } from '../modules/cognition/cognition-domain-contract.js';
import { JudgmentStandardPayloadV1Schema } from '../modules/cognition/judgment-standard-contract.js';
import { judgmentStandardPayloadDigest } from '../modules/cognition/judgment-standard-digest.js';
import { invalid, numberValue, stringValue, validNonnegative, validSha256, validText } from './portable-archive-semantic-base.js';

export interface PortableJudgmentStandardBasisRef {
  readonly sourceRevisionId: string;
  readonly evidenceSpanId: string;
}

export interface PortableJudgmentStandardProposalRelation {
  readonly portableStandardId: string;
  readonly basisRefs: readonly PortableJudgmentStandardBasisRef[];
  readonly authorEvidenceSpanId: string | null;
}

function basisRef(value: unknown): PortableJudgmentStandardBasisRef {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join('\0') !== 'evidenceSpanId\0sourceRevisionId') invalid();
  return {
    sourceRevisionId: stringValue(record.sourceRevisionId, 512),
    evidenceSpanId: stringValue(record.evidenceSpanId, 512),
  };
}

export function parsePortableJudgmentStandardProposal(body: Record<string, unknown>): PortableJudgmentStandardProposalRelation {
  const portableStandardId = stringValue(body.portableStandardId, 512);
  const version2 = body.recordVersion === 2;
  const basisRefs =
    version2 && Array.isArray(body.basisRefs)
      ? body.basisRefs.map(basisRef)
      : !version2
        ? [{ sourceRevisionId: stringValue(body.sourceRevisionId, 512), evidenceSpanId: stringValue(body.evidenceSpanId, 512) }]
        : invalid();
  const payload = JudgmentStandardPayloadV1Schema.safeParse(body.payload);
  const basisSpanIds = new Set(basisRefs.map((ref) => ref.evidenceSpanId));
  const authorEvidenceSpanId = version2 && body.authorEvidenceSpanId !== null ? stringValue(body.authorEvidenceSpanId, 512) : null;
  const applicabilityEvidenceSpanIds =
    version2 && Array.isArray(body.applicabilityEvidenceSpanIds)
      ? body.applicabilityEvidenceSpanIds.map((value) => stringValue(value, 512))
      : !version2
        ? []
        : invalid();
  if (
    basisRefs.length < 1 ||
    basisRefs.length > 16 ||
    basisSpanIds.size !== basisRefs.length ||
    (authorEvidenceSpanId !== null && !basisSpanIds.has(authorEvidenceSpanId)) ||
    applicabilityEvidenceSpanIds.length > 16 ||
    new Set(applicabilityEvidenceSpanIds).size !== applicabilityEvidenceSpanIds.length ||
    applicabilityEvidenceSpanIds.some((spanId) => !basisSpanIds.has(spanId)) ||
    !validText(stringValue(body.canonicalStatement, 16 * 1024 * 1024), 16 * 1024 * 1024) ||
    !payload.success ||
    !validSha256(body.payloadDigest) ||
    judgmentStandardPayloadDigest(payload.data) !== body.payloadDigest ||
    !TemporalValiditySchema.safeParse(body.temporalValidity).success ||
    !validNonnegative(numberValue(body.createdAtMs))
  )
    invalid();
  return { portableStandardId, basisRefs, authorEvidenceSpanId };
}
