import { describe, expect, it } from 'vitest';
import { canonicalRetrievalRerankReceiptJson, parseRetrievalRerankReceiptJson } from './retrieval-rerank-receipt.js';

describe('retrieval rerank receipt codec', () => {
  it('uses the shared code-unit canonical key order and round-trips one strict receipt', () => {
    const receipt = {
      profileId: 'profile-1',
      profileGeneration: 2,
      permissionId: 'permission-1',
      permissionGeneration: 3,
      destinationFingerprint: `sha256:${'a'.repeat(64)}`,
      capabilityFingerprint: `sha256:${'b'.repeat(64)}`,
      candidateDigest: 'c'.repeat(64),
    };
    const encoded = canonicalRetrievalRerankReceiptJson(receipt);

    expect(encoded).toBe(
      `{"candidateDigest":"${'c'.repeat(64)}",` +
        `"capabilityFingerprint":"sha256:${'b'.repeat(64)}",` +
        `"destinationFingerprint":"sha256:${'a'.repeat(64)}",` +
        '"permissionGeneration":3,"permissionId":"permission-1",' +
        '"profileGeneration":2,"profileId":"profile-1"}',
    );
    expect(parseRetrievalRerankReceiptJson(encoded)).toEqual(receipt);
  });
});
