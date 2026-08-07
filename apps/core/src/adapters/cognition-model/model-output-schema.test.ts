import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA,
  CognitionInterpretationBatchSchema,
} from './model-output-schema.js';
import { COGNITION_TYPES } from '../../modules/cognition/cognition-model-port.js';

/**
 * F1-04: the structured-output contract. The Zod boundary is the validation
 * truth; the JSON Schema sent as response_format must describe the same
 * shape so providers enforce it server-side.
 */

const FIXTURES_DIR = fileURLToPath(
  new URL('../../../test-fixtures/cognition-model', import.meta.url),
);

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(`${FIXTURES_DIR}/${name}`, 'utf8'));
}

describe('cognition model output schema (F1-04)', () => {
  it('accepts the valid batch fixture', () => {
    const parsed = CognitionInterpretationBatchSchema.safeParse(fixture('valid-batch.json'));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.interpretations[0]?.type).toBe('OperationalLearning');
    }
  });

  it('rejects the schema-mismatch and unknown-type fixtures', () => {
    expect(CognitionInterpretationBatchSchema.safeParse(fixture('schema-mismatch.json')).success).toBe(
      false,
    );
    expect(CognitionInterpretationBatchSchema.safeParse(fixture('unknown-type.json')).success).toBe(
      false,
    );
  });

  it('rejects extra keys, empty interpretations and out-of-enum uncertainty', () => {
    expect(
      CognitionInterpretationBatchSchema.safeParse({ interpretations: [], unexpected: 1 }).success,
    ).toBe(false);
    expect(
      CognitionInterpretationBatchSchema.safeParse({
        interpretations: [
          {
            statement: 'x',
            type: 'WorldClaim',
            targetSpanIds: ['s1'],
            sourceRevisionIds: [],
            uncertainty: 'CERTAIN',
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('covers exactly the seven F1 cognition types in both contracts', () => {
    expect(COGNITION_TYPES).toHaveLength(7);
    const jsonSchemaTypes = (
      (COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA['properties'] as Record<string, unknown>)[
        'interpretations'
      ] as Record<string, unknown>
    );
    expect(jsonSchemaTypes).toBeDefined();
    const items = jsonSchemaTypes['items'] as Record<string, unknown>;
    const properties = items['properties'] as Record<string, unknown>;
    expect(properties['type']).toEqual({ enum: [...COGNITION_TYPES] });
  });

  it('pins the response_format JSON Schema shape (closed object, bounded arrays)', () => {
    expect(COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA['type']).toBe('object');
    expect(COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA['additionalProperties']).toBe(false);
    expect(COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA['required']).toEqual(['interpretations']);
    // F1-07: every interpretation carries a nullable relation judgment whose
    // revision reference must be one of the request's listed candidates.
    const interpretations = (
      COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA['properties'] as Record<string, unknown>
    )['interpretations'] as Record<string, unknown>;
    const items = interpretations['items'] as Record<string, unknown>;
    expect(items['required']).toContain('relation');
    const relation = (items['properties'] as Record<string, unknown>)['relation'] as Record<
      string,
      unknown
    >;
    expect(relation['anyOf']).toHaveLength(2);
  });
});
