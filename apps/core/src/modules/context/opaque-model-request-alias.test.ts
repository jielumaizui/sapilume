import { describe, expect, it, vi } from 'vitest';
import { CognitionModelPermanentFailure } from '../cognition/cognition-model-port.js';
import {
  createOpaqueModelRequestAliases,
  OPAQUE_MODEL_REQUEST_ALIAS_PATTERN,
} from './opaque-model-request-alias.js';

describe('createOpaqueModelRequestAliases', () => {
  it('creates one request namespace and unique item aliases without canonical input', () => {
    const entropy = vi.fn((size: number) => Uint8Array.from(
      { length: size },
      (_, index) => index + entropy.mock.calls.length,
    ));

    const aliases = createOpaqueModelRequestAliases(2, entropy);

    expect(aliases).toHaveLength(2);
    expect(new Set(aliases).size).toBe(2);
    expect(aliases[0]).toMatch(OPAQUE_MODEL_REQUEST_ALIAS_PATTERN);
    expect(aliases[0]!.split('.')[1]).toBe(aliases[1]!.split('.')[1]);
    expect(entropy.mock.calls).toEqual([[32], [16], [16]]);
  });

  it('rejects an entropy source that collides before any model call', () => {
    expect(() => createOpaqueModelRequestAliases(2, (size) => new Uint8Array(size))).toThrow(
      CognitionModelPermanentFailure,
    );
  });
});
