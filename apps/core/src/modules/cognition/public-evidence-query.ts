import { z } from 'zod';
import { PublicEvidenceSpanRefSchema } from '../data-lifecycle/external-search-authorization.js';

export const PublicEvidenceQueryAcceptanceSchema = z
  .object({
    mode: z.literal('PUBLIC_ENVELOPE'),
    authorizationId: z.string().uuid(),
    authorizationGeneration: z.number().int().positive(),
    authorizationScopeDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    basis: z.array(PublicEvidenceSpanRefSchema).min(1).max(128),
    terms: z
      .array(
        z
          .object({
            evidenceSpanId: z.string().min(1),
            startCharacter: z.number().int().nonnegative(),
            endCharacter: z.number().int().positive(),
            text: z.string().min(2).max(40),
          })
          .strict(),
      )
      .min(1)
      .max(12),
  })
  .strict()
  .superRefine((value, context) => {
    const ids = new Set(value.basis.map((span) => span.evidenceSpanId));
    if (ids.size !== value.basis.length) context.addIssue({ code: 'custom', path: ['basis'], message: 'public basis spans must be unique' });
    if (value.terms.some((term) => !ids.has(term.evidenceSpanId) || term.endCharacter - term.startCharacter !== term.text.length))
      context.addIssue({ code: 'custom', path: ['terms'], message: 'terms must identify exact public span characters' });
  });
export type PublicEvidenceQueryAcceptance = z.infer<typeof PublicEvidenceQueryAcceptanceSchema>;

export const ExternalEvidenceQueryAcceptanceSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('EXACT_USER_QUERY') }).strict(),
  PublicEvidenceQueryAcceptanceSchema,
]);

/** Every variable term is copied from an accepted public quote. */
export function publicEvidenceQueryQuestion(acceptance: PublicEvidenceQueryAcceptance, round: 1 | 2): string {
  const terms = acceptance.terms.map((term) => term.text).join(' ');
  return round === 1 ? terms : `Independent primary public evidence: ${terms}`;
}
