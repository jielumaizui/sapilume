import { describe, expect, it } from 'vitest';
import {
  F1_CONFIGURATION_KEYS,
  type ConfigurationEntryView,
} from '@sapilume/core/control-center/user-control-contract';
import {
  assertConfigurationCatalogComplete,
  CONFIGURATION_PRESENTATIONS,
} from './configuration-presentations';

function entry(key: string): ConfigurationEntryView {
  return {
    key,
    owner: 'test-owner',
    valueType: 'integer',
    unit: 'items',
    scope: 'USER_GLOBAL',
    visibility: 'STANDARD',
    applyMode: 'NEXT_OPERATION',
    sensitivity: 'PUBLIC_CONFIG',
    defaultMode: 'FIXED',
    defaultValue: 1,
    hardMinimum: 1,
    hardMaximum: 10,
    savedValue: null,
    effectiveValue: 1,
    revision: 0,
    updatedAtMs: null,
  };
}

describe('Settings ConfigurationCatalog completeness', () => {
  it('gives every registered F1 key exactly one typed presentation', () => {
    expect(Object.keys(CONFIGURATION_PRESENTATIONS)).toEqual([...F1_CONFIGURATION_KEYS]);
    const catalog = F1_CONFIGURATION_KEYS.map(entry);
    expect(() => assertConfigurationCatalogComplete(catalog)).not.toThrow();
    expect(catalog).toHaveLength(15);
  });

  it('fails closed for a missing, duplicate, or unknown catalog key', () => {
    expect(() => assertConfigurationCatalogComplete(F1_CONFIGURATION_KEYS.slice(1).map(entry))).toThrow(
      /registry mismatch/,
    );
    expect(() => assertConfigurationCatalogComplete([
      ...F1_CONFIGURATION_KEYS.map(entry),
      entry(F1_CONFIGURATION_KEYS[0]),
    ])).toThrow(/registry mismatch/);
    expect(() => assertConfigurationCatalogComplete([
      ...F1_CONFIGURATION_KEYS.slice(1).map(entry),
      entry('future.unpresented.key'),
    ])).toThrow(/registry mismatch/);
  });
});
