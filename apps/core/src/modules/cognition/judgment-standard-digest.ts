import { createHash } from 'node:crypto';
import { canonicalJudgmentStandardPayloadV1 } from './judgment-standard-contract.js';

export function judgmentStandardPayloadDigest(input: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalJudgmentStandardPayloadV1(input)), 'utf8')
    .digest('hex');
}
