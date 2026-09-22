import { z } from 'zod';

export const CreateExternalEvidenceRequestSchema = z
  .object({
    commandId: z.string().uuid(),
    cognitionId: z.string().min(1),
    expectedRevisionId: z.string().min(1),
    requirementOrdinal: z.number().int().nonnegative().max(7),
    requestText: z.string().min(1).max(4_000),
    publicQuestion: z.string().min(8).max(240),
    publicQuestionPubliclyApproved: z.literal(true),
    expectedP5Revision: z.number().int().nonnegative(),
    expectedDataPermissionGeneration: z.number().int().nonnegative(),
    expectedDeletionGeneration: z.number().int().nonnegative(),
    expectedRestoreEpoch: z.number().int().nonnegative(),
  })
  .strict();
export type CreateExternalEvidenceRequest = z.infer<typeof CreateExternalEvidenceRequestSchema>;

export const ConfirmAutomaticExternalEvidenceQuerySchema = z
  .object({
    commandId: z.string().uuid(),
    cognitionId: z.string().min(1),
    expectedRevisionId: z.string().min(1),
    checkpointId: z.string().uuid(),
    gapId: z.string().uuid(),
    gapGeneration: z.number().int().positive(),
    publicQuestion: z.string().min(8).max(240),
    publicQuestionPubliclyApproved: z.literal(true),
    expectedP5Revision: z.number().int().nonnegative(),
    expectedDataPermissionGeneration: z.number().int().nonnegative(),
    expectedDeletionGeneration: z.number().int().nonnegative(),
    expectedRestoreEpoch: z.number().int().nonnegative(),
  })
  .strict();
export type ConfirmAutomaticExternalEvidenceQuery = z.infer<typeof ConfirmAutomaticExternalEvidenceQuerySchema>;

export function isExplicitExternalEvidenceRequest(text: string): boolean {
  if (
    [
      /(?:不要|不用|不必|别|请勿|无需|禁止).{0,12}(?:查找|搜索|检索|寻找)/iu,
      /\b(?:(?:do|please|must|should)\s+not|don['’]t|never|no\s+need\s+to)\s+(?:search|find|look\s+up)\b/iu,
    ].some((pattern) => pattern.test(text))
  )
    return false;
  return [
    /(?:查找|搜索|检索|寻找).{0,50}(?:外部|公开|反证|资料|证据|依据)/iu,
    /\b(?:search|find|look up).{0,70}\b(?:external|public|evidence|sources|counterevidence)\b/iu,
  ].some((pattern) => pattern.test(text));
}
