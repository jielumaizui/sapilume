import { z } from 'zod';
import {
  AllowedInfluenceSchema,
  ApplicabilityProfileSchema,
  ProposedCognitionTypeSchema,
  TemporalValiditySchema,
} from '../../modules/cognition/cognition-domain-contract.js';

export const CognitionProposalRecordSchema = z
  .object({
    proposalId: z.string().min(1),
    proposalIdentity: z.string().min(1),
    operationId: z.string().min(1),
    interpretationId: z.string().min(1).nullable(),
    canonicalStatement: z.string().min(1),
    statementDigest: z.string().min(1),
    type: ProposedCognitionTypeSchema,
    applicability: ApplicabilityProfileSchema,
    effectiveAllowedInfluence: z.array(AllowedInfluenceSchema).min(1),
    temporalValidity: TemporalValiditySchema,
    uncertainty: z.number().min(0).max(1),
    assertionStatus: z.enum(['AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED']),
    disposition: z.enum(['COMMITTED', 'NO_CHANGE_IDEMPOTENT', 'DEFERRED']),
    cognitionId: z.string().min(1).nullable(),
    createdAtMs: z.number().int(),
  })
  .strict();
