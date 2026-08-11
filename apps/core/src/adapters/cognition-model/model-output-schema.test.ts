import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA,
  CognitionInterpretationBatchSchema,
  createCognitionInterpretationBatchJsonSchema,
} from './model-output-schema.js';
import {
  COGNITION_RELATION_JUDGMENT_KINDS,
  COGNITION_TYPES,
  TYPE_ALLOWED_INFLUENCE,
} from '../../modules/cognition/cognition-domain-contract.js';
import { buildProfileSmokeRequest } from '../../modules/cognition/cognition-model-port.js';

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

  it('rejects extra keys, empty interpretations and out-of-range confidence', () => {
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
            applicability: { summary: 'x', activities: [], objects: [], toolsTechnologies: [], environments: [], audiences: [] },
            allowedInfluence: ['RETRIEVAL'],
            temporalValidity: { kind: 'STANDING' },
            assertionStatus: 'AUTO_DERIVED',
            confidence: 2,
            rationaleSummary: '',
            relation: null,
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('requires a structurally valid, ordered temporal fact', () => {
    const batch = fixture('valid-batch.json') as {
      interpretations: Array<Record<string, unknown>>;
    };
    const validInterval = structuredClone(batch);
    validInterval.interpretations[0]!.temporalValidity = {
      kind: 'EFFECTIVE_DURING',
      effectiveFromMs: 1_700_000_000_000,
      expiresAtMs: 1_700_000_000_001,
    };
    expect(CognitionInterpretationBatchSchema.safeParse(validInterval).success).toBe(true);

    const invalidInterval = structuredClone(validInterval);
    invalidInterval.interpretations[0]!.temporalValidity = {
      kind: 'EFFECTIVE_DURING',
      effectiveFromMs: 1_700_000_000_001,
      expiresAtMs: 1_700_000_000_001,
    };
    expect(CognitionInterpretationBatchSchema.safeParse(invalidInterval).success).toBe(false);

    for (const malformedTime of [1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const invalidTimestamp = structuredClone(batch);
      invalidTimestamp.interpretations[0]!.temporalValidity = {
        kind: 'EFFECTIVE_FROM',
        effectiveFromMs: malformedTime,
      };
      expect(CognitionInterpretationBatchSchema.safeParse(invalidTimestamp).success).toBe(false);
    }
  });

  it('covers exactly the six final cognition types in both contracts', () => {
    expect(COGNITION_TYPES).toHaveLength(6);
    const jsonSchemaTypes = (
      (COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA['properties'] as Record<string, unknown>)[
        'interpretations'
      ] as Record<string, unknown>
    );
    expect(jsonSchemaTypes).toBeDefined();
    const items = jsonSchemaTypes['items'] as Record<string, unknown>;
    const properties = items['properties'] as Record<string, unknown>;
    expect(properties['type']).toEqual({ enum: [...COGNITION_TYPES] });
    expect(buildProfileSmokeRequest('policy').allowedInfluenceCaps).toBe(
      TYPE_ALLOWED_INFLUENCE,
    );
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
    expect(items['required']).toContain('temporalValidity');
    const relation = (items['properties'] as Record<string, unknown>)['relation'] as Record<
      string,
      unknown
    >;
    expect(relation['anyOf']).toHaveLength(2);
    const temporalValidity = (items['properties'] as Record<string, unknown>)[
      'temporalValidity'
    ] as Record<string, unknown>;
    expect(temporalValidity['oneOf']).toHaveLength(4);
  });

  it('narrows a request schema to its exact reference windows and permits no relation without candidates', () => {
    const schema = createCognitionInterpretationBatchJsonSchema(buildProfileSmokeRequest('smoke'));
    const interpretations = (schema['properties'] as Record<string, unknown>)[
      'interpretations'
    ] as Record<string, unknown>;
    const properties = (interpretations['items'] as Record<string, unknown>)[
      'properties'
    ] as Record<string, unknown>;

    expect((properties['targetSpanIds'] as Record<string, unknown>)['items']).toEqual({
      type: 'string',
      minLength: 1,
      enum: ['smoke-span-1', 'smoke-span-2'],
    });
    expect((properties['sourceRevisionIds'] as Record<string, unknown>)['items']).toEqual({
      type: 'string',
      minLength: 1,
      enum: ['smoke-revision-1'],
    });
    expect(properties['relation']).toEqual({ type: 'null' });
  });

  it('permits relation references only from the request candidate window', () => {
    const schema = createCognitionInterpretationBatchJsonSchema({
      ...buildProfileSmokeRequest('candidate-window'),
      allowedTypes: ['OperationalLearning'],
      candidateRevisions: [
        {
          revisionId: 'candidate-revision-1',
          statement: 'The orchard has three trees.',
          temporalValidity: { kind: 'STANDING' },
        },
      ],
    });
    const interpretations = (schema['properties'] as Record<string, unknown>)[
      'interpretations'
    ] as Record<string, unknown>;
    const properties = (interpretations['items'] as Record<string, unknown>)[
      'properties'
    ] as Record<string, unknown>;
    const relation = properties['relation'] as { anyOf: Array<Record<string, unknown>> };
    const relationObject = relation.anyOf[0] as Record<string, unknown>;
    const relationProperties = relationObject['properties'] as Record<string, unknown>;

    expect(properties['type']).toEqual({ enum: ['OperationalLearning'] });
    expect(relationProperties['revisionId']).toEqual({
      type: 'string',
      minLength: 1,
      enum: ['candidate-revision-1'],
    });
    expect(relationObject['required']).toEqual([
      'revisionId',
      'kind',
      'confidence',
      'explanation',
    ]);
    expect(relationProperties['kind']).toEqual({
      enum: [...COGNITION_RELATION_JUDGMENT_KINDS],
    });
    expect(relationProperties['confidence']).toEqual({
      type: 'number',
      minimum: 0,
      maximum: 1,
    });
    expect(relation.anyOf[1]).toEqual({ type: 'null' });
  });

  it('enforces relation explanation by UTF-8 bytes, not JavaScript characters', () => {
    const batch = fixture('valid-batch.json') as {
      interpretations: Array<Record<string, unknown>>;
    };
    batch.interpretations[0]!.relation = {
      revisionId: 'candidate-revision-1',
      kind: 'RELATED',
      confidence: 0.5,
      explanation: '界'.repeat(342),
    };
    expect(CognitionInterpretationBatchSchema.safeParse(batch).success).toBe(false);
  });
});
