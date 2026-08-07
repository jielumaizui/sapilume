import { z } from 'zod';

/**
 * The durable scope vocabulary shared by Core's browser-safe wire contracts
 * and its server-only Cognition domain. Keep it independent of proposal
 * hashing so importing a browser route contract never pulls Node crypto.
 */
export const EffectiveCognitionScopeSchema = z.enum([
  'PROJECT',
  'PROJECT_AGENT',
  'USER_GLOBAL',
]);
export type EffectiveCognitionScope = z.infer<typeof EffectiveCognitionScopeSchema>;
