import { z } from 'zod';

export const ExternalEvidenceRelationCandidateSchema = z
  .object({
    evidenceSpanId: z.string().min(1),
    provenanceGroupKey: z.string().min(1),
    relation: z.enum(['SUPPORTS', 'CHALLENGES', 'UNRELATED']),
    coverage: z.enum(['COMPLETE', 'PARTIAL', 'NONE']),
  })
  .strict()
  .refine((candidate) => candidate.relation !== 'UNRELATED' || candidate.coverage === 'NONE');
export type ExternalEvidenceRelationCandidate = z.infer<typeof ExternalEvidenceRelationCandidateSchema>;

/** Structural gap status only; a relation candidate never changes the standard or establishes world truth. */
export function externalEvidenceCoverage(
  minIndependentGroups: number,
  candidates: readonly ExternalEvidenceRelationCandidate[],
  requirementRole: 'SUPPORT' | 'CHALLENGE' | 'MISSING_CONDITION' = 'SUPPORT',
) {
  if (!Number.isSafeInteger(minIndependentGroups) || minIndependentGroups < 1) throw new Error('EXTERNAL_EVIDENCE_REQUIREMENT_INVALID');
  const relevant = candidates.filter((candidate) => candidate.relation !== 'UNRELATED');
  const expectedRelation = requirementRole === 'CHALLENGE' ? 'CHALLENGES' : 'SUPPORTS';
  const supporting = relevant.filter((candidate) => candidate.relation === expectedRelation && candidate.coverage !== 'NONE');
  const completeGroups = new Set(supporting.filter((candidate) => candidate.coverage === 'COMPLETE').map((candidate) => candidate.provenanceGroupKey));
  return {
    state: completeGroups.size >= minIndependentGroups ? 'ADDRESSED' : relevant.length > 0 ? 'PARTIALLY_ADDRESSED' : 'CLOSED_UNRESOLVED',
    reformulationReason:
      completeGroups.size >= minIndependentGroups
        ? null
        : supporting.length > 0 && new Set(supporting.map((candidate) => candidate.provenanceGroupKey)).size < minIndependentGroups
          ? 'SINGLE_PROVENANCE_GROUP'
          : 'REQUIREMENT_NOT_COVERED',
    supportingEvidenceSpanIds: supporting.map((candidate) => candidate.evidenceSpanId),
  } as const;
}
