import { randomBytes } from 'node:crypto';
import { CognitionModelPermanentFailure } from '../cognition/cognition-model-port.js';
import { RERANKER_CANDIDATE_LIMIT_MAX } from '../user-control/user-control-contract.js';

export type ModelRequestEntropy = (size: number) => Uint8Array;
export const OPAQUE_MODEL_REQUEST_ALIAS_PATTERN = /^r1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}$/u;

function entropyToken(
  size: number,
  entropy: ModelRequestEntropy,
): string {
  let bytes: Uint8Array;
  try {
    bytes = entropy(size);
  } catch {
    throw new CognitionModelPermanentFailure(
      'MODEL_REQUEST_ALIAS_INVALID',
      'opaque model request entropy generation failed',
    );
  }
  if (bytes.byteLength !== size) {
    throw new CognitionModelPermanentFailure(
      'MODEL_REQUEST_ALIAS_INVALID',
      'opaque model request entropy had an invalid length',
    );
  }
  return Buffer.from(bytes).toString('base64url');
}

/** Creates request-local aliases from a 256-bit namespace and 128-bit item entropy. */
export function createOpaqueModelRequestAliases(
  count: number,
  entropy: ModelRequestEntropy = randomBytes,
): readonly string[] {
  if (!Number.isSafeInteger(count) || count < 1 || count > RERANKER_CANDIDATE_LIMIT_MAX) {
    throw new CognitionModelPermanentFailure(
      'MODEL_REQUEST_ALIAS_INVALID',
      'opaque model request alias count is outside its bound',
    );
  }
  const namespace = entropyToken(32, entropy);
  const aliases = Array.from(
    { length: count },
    () => `r1.${namespace}.${entropyToken(16, entropy)}`,
  );
  if (new Set(aliases).size !== aliases.length) {
    throw new CognitionModelPermanentFailure(
      'MODEL_REQUEST_ALIAS_INVALID',
      'opaque model request alias entropy collided',
    );
  }
  return aliases;
}
