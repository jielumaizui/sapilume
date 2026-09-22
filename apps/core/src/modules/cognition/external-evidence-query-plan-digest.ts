import { createHash } from 'node:crypto';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { ExternalEvidenceQueryPlanPayloadSchema } from './external-evidence-query-plan.js';

export function externalEvidenceQueryDigest(question: string): string {
  return createHash('sha256').update(question, 'utf8').digest('hex');
}

export function externalEvidencePlanDigest(plan: unknown): string {
  return createHash('sha256')
    .update(canonicalJsonScj1(ExternalEvidenceQueryPlanPayloadSchema.parse(plan)), 'utf8')
    .digest('hex');
}
