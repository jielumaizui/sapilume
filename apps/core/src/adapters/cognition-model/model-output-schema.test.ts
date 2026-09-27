import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { COGNITION_RELATION_JUDGMENT_KINDS, COGNITION_TYPES, TYPE_ALLOWED_INFLUENCE } from '../../modules/cognition/cognition-domain-contract.js';
import { buildProfileSmokeRequest } from '../../modules/cognition/cognition-model-port.js';
import {
  COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA,
  CognitionInterpretationBatchSchema,
  createCognitionInterpretationBatchJsonSchema,
} from './model-output-schema.js';

/**
 * F1-04: the structured-output contract. The Zod boundary is the validation
 * truth; the JSON Schema sent as response_format must describe the same
 * shape so providers enforce it server-side.
 */

const FIXTURES_DIR = fileURLToPath(new URL('../../../test-fixtures/cognition-model', import.meta.url));

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(`${FIXTURES_DIR}/${name}`, 'utf8'));
}

describe('cognition model output schema (F1-04)', () => {
  if (process.platform === 'win32') {
    it('bounds optional topic suggestions and normalizes names before duplicate rejection', () => {
      for (const topicSuggestions of [undefined, null, [], ['工程设计', 'Operational learning']]) {
        expect(CognitionInterpretationBatchSchema.safeParse({ interpretations: [], topicSuggestions }).success).toBe(true);
      }
      for (const topicSuggestions of [
        [' '],
        ['x'.repeat(513)],
        ['中'.repeat(171)],
        ['same', ' same '],
        Array.from({ length: 9 }, (_, index) => `topic-${index}`),
      ]) {
        expect(CognitionInterpretationBatchSchema.safeParse({ interpretations: [], topicSuggestions }).success).toBe(false);
      }
      expect(CognitionInterpretationBatchSchema.parse({ interpretations: [], topicSuggestions: [' topic '] }).topicSuggestions).toEqual(['topic']);
    });
  }

  it('accepts the valid batch fixture', () => {
    const parsed = CognitionInterpretationBatchSchema.safeParse(fixture('valid-batch.json'));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.interpretations[0]?.type).toBe('OperationalLearning');
    }
  });

  it('rejects the schema-mismatch and unknown-type fixtures', () => {
    expect(CognitionInterpretationBatchSchema.safeParse(fixture('schema-mismatch.json')).success).toBe(false);
    expect(CognitionInterpretationBatchSchema.safeParse(fixture('unknown-type.json')).success).toBe(false);
  });

  it('rejects extra keys and out-of-range confidence', () => {
    expect(CognitionInterpretationBatchSchema.safeParse({ interpretations: [], unexpected: 1 }).success).toBe(false);
    expect(
      CognitionInterpretationBatchSchema.safeParse({
        interpretations: [
          {
            statement: 'x',
            type: 'WorldClaim',
            targetSpanIds: ['s1'],
            sourceRevisionIds: [],
            applicability: {
              summary: 'x',
              activities: [],
              objects: [],
              toolsTechnologies: [],
              environments: [],
              audiences: [],
            },
            allowedInfluence: ['RETRIEVAL'],
            temporalValidity: { kind: 'STANDING' },
            assertionStatus: 'AUTO_DERIVED',
            confidence: 2,
            rationaleSummary: '',
            relations: [],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('represents a zero-candidate automatic window without inventing cognition', () => {
    expect(
      CognitionInterpretationBatchSchema.safeParse({
        interpretations: [],
        windowContentResult: { kind: 'NO_DURABLE_VALUE', reasonCode: 'TRANSIENT_TASK_DETAIL' },
        windowBoundaryReview: {
          decision: 'CLOSE',
          reasonCode: 'COHERENT_UNIT_COMPLETE',
          openClaimSpanIds: [],
          revisitTrigger: null,
        },
      }).success,
    ).toBe(true);
    expect(
      CognitionInterpretationBatchSchema.safeParse({
        interpretations: [],
        windowContentResult: { kind: 'DEFERRED', reasonCode: 'OPEN_REFERENCE', revisitTrigger: 'NEXT_COMPLETE_TURN' },
        windowBoundaryReview: {
          decision: 'WAIT_FOR_CONTEXT',
          reasonCode: 'OPEN_REFERENCE',
          openClaimSpanIds: ['span-1'],
          revisitTrigger: null,
        },
      }).success,
    ).toBe(false);
  });

  it('rejects evidence-shaped reason text and duplicate open-claim references', () => {
    const base = {
      interpretations: [],
      windowContentResult: { kind: 'DEFERRED', reasonCode: 'OPEN_REFERENCE', revisitTrigger: 'NEXT_COMPLETE_TURN' },
      windowBoundaryReview: {
        decision: 'WAIT_FOR_CONTEXT',
        reasonCode: 'OPEN_REFERENCE',
        openClaimSpanIds: ['span-1'],
        revisitTrigger: 'NEXT_COMPLETE_TURN',
      },
    } as const;
    expect(CognitionInterpretationBatchSchema.safeParse(base).success).toBe(true);
    expect(
      CognitionInterpretationBatchSchema.safeParse({
        ...base,
        windowContentResult: {
          kind: 'DEFERRED',
          reasonCode: 'user said their secret is 123',
          revisitTrigger: 'NEXT_COMPLETE_TURN',
        },
      }).success,
    ).toBe(false);
    expect(
      CognitionInterpretationBatchSchema.safeParse({
        ...base,
        windowBoundaryReview: { ...base.windowBoundaryReview, openClaimSpanIds: ['span-1', 'span-1'] },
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
    const jsonSchemaTypes = (COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA['properties'] as Record<string, unknown>)['interpretations'] as Record<string, unknown>;
    expect(jsonSchemaTypes).toBeDefined();
    const items = jsonSchemaTypes['items'] as Record<string, unknown>;
    const properties = items['properties'] as Record<string, unknown>;
    expect(properties['type']).toEqual({ enum: [...COGNITION_TYPES] });
    expect(buildProfileSmokeRequest('policy').allowedInfluenceCaps).toBe(TYPE_ALLOWED_INFLUENCE);
  });

  it('pins the response_format JSON Schema shape (closed object, bounded arrays)', () => {
    expect(COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA['type']).toBe('object');
    expect(COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA['additionalProperties']).toBe(false);
    expect(COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA['required']).toEqual(['interpretations']);
    // P2-03C: every interpretation carries one bounded judgment set whose
    // revision references must be unique members of the request candidate window.
    const interpretations = (COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA['properties'] as Record<string, unknown>)['interpretations'] as Record<string, unknown>;
    const items = interpretations['items'] as Record<string, unknown>;
    expect(items['required']).toContain('relations');
    expect(items['required']).toContain('temporalValidity');
    const relations = (items['properties'] as Record<string, unknown>)['relations'] as Record<string, unknown>;
    expect(relations).toMatchObject({ type: 'array', maxItems: 8, uniqueItems: true });
    const temporalValidity = (items['properties'] as Record<string, unknown>)['temporalValidity'] as Record<string, unknown>;
    expect(temporalValidity['oneOf']).toHaveLength(4);
    expect(temporalValidity['oneOf']).toContainEqual(
      expect.objectContaining({
        description: 'A half-open UTC-ms interval: effectiveFromMs must be strictly less than expiresAtMs.',
        required: ['kind', 'effectiveFromMs', 'expiresAtMs'],
      }),
    );
  });

  it('narrows a request schema to its exact reference windows and permits no relation without candidates', () => {
    const schema = createCognitionInterpretationBatchJsonSchema(buildProfileSmokeRequest('smoke'));
    const interpretations = (schema['properties'] as Record<string, unknown>)['interpretations'] as Record<string, unknown>;
    const properties = (interpretations['items'] as Record<string, unknown>)['properties'] as Record<string, unknown>;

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
    expect(properties['relations']).toMatchObject({
      type: 'array',
      maxItems: 0,
      uniqueItems: true,
    });
  });

  it('requires boundary review only for automatic windows and keeps explicit output non-empty', () => {
    const base = buildProfileSmokeRequest('window-contract');
    const explicit = createCognitionInterpretationBatchJsonSchema(base);
    const explicitProperties = explicit['properties'] as Record<string, Record<string, unknown>>;
    expect(explicitProperties['interpretations']?.['minItems']).toBe(1);
    expect(explicitProperties['windowContentResult']).toBeUndefined();
    expect(explicitProperties['windowBoundaryReview']).toBeUndefined();

    const automatic = createCognitionInterpretationBatchJsonSchema({
      ...base,
      triggerKind: 'AUTOMATIC_WINDOW',
      windowBoundaryConstraint: 'MUST_KEEP_OPEN',
    });
    const automaticProperties = automatic['properties'] as Record<string, Record<string, unknown>>;
    expect(automatic['required']).toContain('windowContentResult');
    expect(automatic['required']).toContain('windowBoundaryReview');
    expect(automaticProperties['interpretations']?.['minItems']).toBe(0);
    const review = automaticProperties['windowBoundaryReview']?.['anyOf'] as Array<Record<string, unknown>> | undefined;
    const reviewProperties = review?.[0]?.['properties'] as Record<string, Record<string, unknown>>;
    expect(reviewProperties['decision']).toEqual({ enum: ['KEEP_OPEN'] });
    expect(reviewProperties['openClaimSpanIds']?.['items']).toMatchObject({
      enum: ['smoke-span-1', 'smoke-span-2'],
    });
    expect(reviewProperties['openClaimSpanIds']?.['uniqueItems']).toBe(true);
    expect(reviewProperties['reasonCode']?.['pattern']).toBe('^[A-Z][A-Z0-9_]{0,127}$');
    const file = createCognitionInterpretationBatchJsonSchema({
      ...base,
      triggerKind: 'AUTOMATIC_WINDOW',
      windowBoundaryConstraint: undefined,
    });
    expect((file['properties'] as Record<string, unknown>)['windowBoundaryReview']).toEqual({ type: 'null' });
  });

  it('requires only the strict judgment for a consolidation request', () => {
    const schema = createCognitionInterpretationBatchJsonSchema({
      ...buildProfileSmokeRequest('consolidation-contract'),
      triggerKind: 'CONSOLIDATION',
    });
    const properties = schema['properties'] as Record<string, Record<string, unknown>>;
    expect(schema['required']).toContain('consolidationJudgment');
    expect(properties['consolidationJudgment']).toBeDefined();
    expect(properties['windowContentResult']).toBeUndefined();
    expect(properties['windowBoundaryReview']).toBeUndefined();
    expect(properties['interpretations']?.['minItems']).toBe(0);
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
    const interpretations = (schema['properties'] as Record<string, unknown>)['interpretations'] as Record<string, unknown>;
    const properties = (interpretations['items'] as Record<string, unknown>)['properties'] as Record<string, unknown>;
    const relations = properties['relations'] as Record<string, unknown>;
    const relationObject = relations['items'] as Record<string, unknown>;
    const relationProperties = relationObject['properties'] as Record<string, unknown>;

    expect(properties['type']).toEqual({ enum: ['OperationalLearning'] });
    expect(relationProperties['revisionId']).toEqual({
      type: 'string',
      minLength: 1,
      enum: ['candidate-revision-1'],
    });
    expect(relationObject['required']).toEqual(['revisionId', 'kind', 'confidence', 'explanation']);
    expect(relationProperties['kind']).toEqual({
      enum: [...COGNITION_RELATION_JUDGMENT_KINDS],
    });
    expect(relationProperties['confidence']).toEqual({
      type: 'number',
      minimum: 0,
      maximum: 1,
    });
    expect(relations['maxItems']).toBe(1);
    expect(relations['uniqueItems']).toBe(true);
  });

  it('enforces relation explanation by UTF-8 bytes, not JavaScript characters', () => {
    const batch = fixture('valid-batch.json') as {
      interpretations: Array<Record<string, unknown>>;
    };
    batch.interpretations[0]!.relations = [
      {
        revisionId: 'candidate-revision-1',
        kind: 'RELATED',
        confidence: 0.5,
        explanation: '界'.repeat(342),
      },
    ];
    expect(CognitionInterpretationBatchSchema.safeParse(batch).success).toBe(false);
  });

  it.each([null, '', 'why'])('admits the canonical relation explanation value %j', (explanation) => {
    const batch = fixture('valid-batch.json') as {
      interpretations: Array<Record<string, unknown>>;
    };
    batch.interpretations[0]!.relations = [
      {
        revisionId: 'candidate-revision-1',
        kind: 'RELATED',
        confidence: 0.5,
        explanation,
      },
    ];
    expect(CognitionInterpretationBatchSchema.safeParse(batch).success).toBe(true);
  });

  it('rejects duplicate revision identities even when their relation kinds differ', () => {
    const batch = fixture('valid-batch.json') as {
      interpretations: Array<Record<string, unknown>>;
    };
    batch.interpretations[0]!.relations = [
      { revisionId: 'candidate-1', kind: 'SUPPORTS', confidence: 0.8, explanation: null },
      { revisionId: 'candidate-1', kind: 'RELATED', confidence: 0.7, explanation: null },
    ];
    expect(CognitionInterpretationBatchSchema.safeParse(batch).success).toBe(false);
  });
});
