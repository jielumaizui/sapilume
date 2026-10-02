import { z } from 'zod';
import { ProblemSourceRefSchema } from '../cognition/problem-thread.js';

/** A non-executable EV candidate for an observed boundary of the current product. */
export const ProductChangeProposalSchema = z
  .object({
    boundary: z.enum(['NATIVE_EFFECT', 'CORE_INTERFACE', 'FILE_PARSER', 'NAVIGATION']),
    problemSummary: z.string().min(1).max(600),
    evidenceAliases: z
      .array(z.string().regex(/^e[0-9]{1,2}$/u))
      .min(1)
      .max(22),
    owner: z.enum(['SourceEvidence', 'Cognition', 'Context', 'Action', 'Evolution', 'UserControl', 'AgentRuntime', 'DataLifecycle']),
    consumers: z.array(z.string().min(1).max(160)).min(1).max(8),
    minimumContract: z.string().min(1).max(1200),
    replacementPaths: z.array(z.string().min(1).max(256)).max(20),
    expectedBenefit: z.string().min(1).max(600),
    testSamples: z
      .array(z.object({ input: z.string().min(1).max(600), expected: z.string().min(1).max(600) }).strict())
      .min(1)
      .max(8),
    effectRange: z.string().min(1).max(800),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength > 4096) ctx.addIssue({ code: 'custom', message: 'proposal exceeds 4096 bytes' });
  });
export type ProductChangeProposal = z.infer<typeof ProductChangeProposalSchema>;
export const ProductChangeLearningRefSchema = z.object({ reasonCode: z.literal('REQUIRES_PRODUCT_CHANGE'), learningAttemptId: z.string().uuid() });

export const ProductChangeContinuationSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    expectedRevision: z.number().int().positive(),
    developmentVersion: z.string().min(1).max(128),
    outcome: z.enum(['IMPLEMENTATION_REPORTED', 'FAILED']),
    summary: z.string().min(1).max(600),
    validationRefs: z.array(ProblemSourceRefSchema).min(1).max(20),
  })
  .strict();
export type ProductChangeContinuation = z.infer<typeof ProductChangeContinuationSchema>;
export const ProductChangeViewSchema = z
  .object({
    candidateId: z.string().uuid(),
    proposal: ProductChangeProposalSchema,
    evidenceRefs: z.array(ProblemSourceRefSchema).min(1).max(22),
    continuation: ProductChangeContinuationSchema.nullable(),
    qualification: z.literal('UNQUALIFIED'),
  })
  .strict();
export type ProductChangeView = z.infer<typeof ProductChangeViewSchema>;

export function productChangeMarkdown(view: ProductChangeView): string {
  const p = view.proposal;
  return [
    `# Product change proposal ${view.candidateId}`,
    '',
    p.problemSummary,
    '',
    `Boundary: ${p.boundary}`,
    `Owner: ${p.owner}`,
    `Consumers: ${p.consumers.join(', ')}`,
    '',
    '## Minimum contract',
    '',
    p.minimumContract,
    '',
    '## Evidence',
    '',
    ...view.evidenceRefs.map((ref) => `- Source ${ref.sourceId}; revision ${ref.sourceRevisionId}; span ${ref.evidenceSpanId}`),
    '',
    '## Paths to replace',
    '',
    ...(p.replacementPaths.length === 0 ? ['No existing path identified.'] : p.replacementPaths.map((path) => `- ${path}`)),
    '',
    '## Expected benefit',
    '',
    p.expectedBenefit,
    '',
    '## Validation samples',
    '',
    ...p.testSamples.flatMap((sample, index) => [`${index + 1}. Input: ${sample.input}`, `   Expected: ${sample.expected}`]),
    '',
    '## Effects',
    '',
    p.effectRange,
    '',
    '## Continuation',
    '',
    view.continuation === null
      ? 'No development result linked.'
      : `${view.continuation.developmentVersion}: ${view.continuation.outcome}\n${view.continuation.summary}`,
    '',
    'This proposal and any reported development result are not a qualified learned capability.',
    '',
  ].join('\n');
}
