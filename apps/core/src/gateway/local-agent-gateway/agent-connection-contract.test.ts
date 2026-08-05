import { describe, expect, it } from 'vitest';
import {
  NEEDS_ATTENTION_CODES,
  NEEDS_ATTENTION_REGISTRY,
} from './agent-connection-contract.js';

describe('needs-attention code registry', () => {
  it('has a bilingual title/impact/action entry for every producible code', () => {
    expect(Object.keys(NEEDS_ATTENTION_REGISTRY).sort()).toEqual(
      [...NEEDS_ATTENTION_CODES].sort(),
    );
    for (const code of NEEDS_ATTENTION_CODES) {
      const entry = NEEDS_ATTENTION_REGISTRY[code];
      for (const locale of ['zh', 'en'] as const) {
        expect(entry[locale].title.length).toBeGreaterThan(0);
        expect(entry[locale].impact.length).toBeGreaterThan(0);
        expect(entry[locale].action.length).toBeGreaterThan(0);
      }
    }
  });
});
