import {
  COGNITION_MODEL_OUTPUT_MAX_INTERPRETATIONS,
  COGNITION_MODEL_OUTPUT_MAX_REFERENCES,
  COGNITION_MODEL_OUTPUT_MAX_STATEMENT_CHARS,
  COGNITION_WINDOW_REASON_CODE_PATTERN,
  COGNITION_WINDOW_REVISIT_TRIGGERS,
  CognitionInterpretationBatchSchema as CognitionInterpretationBatchOwnerSchema,
  type CognitionModelRequest,
} from '../../modules/cognition/cognition-model-port.js';
import { ALLOWED_INFLUENCES, COGNITION_RELATION_JUDGMENT_KINDS, COGNITION_TYPES } from '../../modules/cognition/cognition-domain-contract.js';
import { COGNITION_ORGANIZATION_NAME_MAX_BYTES } from '../../modules/cognition/cognition-organization-contract.js';
import { SourceKindSchema } from '../../modules/source-evidence/source-kind-contract.js';

/**
 * The structured-output contract of the OpenAI-compatible adapter (F1-04,
 * The global family exposes typed applicability and AllowedInfluence proposals
 * to admission, plus bounded semantic relation judgments
 * the owner verifies before any relation or lineage write). The Zod schema is the
 * validation truth after `choices[0].message.content` is JSON-parsed; the
 * JSON Schema below is sent as `response_format.json_schema.schema` so
 * OpenAI-compatible providers enforce the same shape server-side. The two
 * are pinned together by tests.
 */

const TEMPORAL_VALIDITY_JSON_SCHEMA: Record<string, unknown> = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: { kind: { enum: ['STANDING'] } },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'effectiveFromMs'],
      properties: {
        kind: { enum: ['EFFECTIVE_FROM'] },
        effectiveFromMs: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'expiresAtMs'],
      properties: {
        kind: { enum: ['EXPIRES_AT'] },
        expiresAtMs: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'effectiveFromMs', 'expiresAtMs'],
      description: 'A half-open UTC-ms interval: effectiveFromMs must be strictly less than expiresAtMs.',
      properties: {
        kind: { enum: ['EFFECTIVE_DURING'] },
        effectiveFromMs: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        expiresAtMs: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      },
    },
  ],
};

const APPLICABILITY_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'activities', 'objects', 'toolsTechnologies', 'environments', 'audiences'],
  properties: {
    summary: { type: 'string', minLength: 1, maxLength: 512 },
    activities: { type: 'array', maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 128 } },
    objects: { type: 'array', maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 128 } },
    toolsTechnologies: { type: 'array', maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 128 } },
    environments: { type: 'array', maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 128 } },
    audiences: { type: 'array', maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 128 } },
  },
};

const JUDGMENT_STANDARD_PAYLOAD_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['trigger', 'judgmentMoves', 'evidenceRequirements', 'applicability', 'recommendedObservation'],
  properties: {
    trigger: {
      type: 'object',
      additionalProperties: false,
      required: ['decisionDomain', 'situationSummary', 'requiredCues', 'excludedCues'],
      properties: {
        decisionDomain: { type: 'string', minLength: 1, maxLength: 128 },
        situationSummary: { type: 'string', minLength: 1, maxLength: 512 },
        requiredCues: { type: 'array', minItems: 1, maxItems: 8, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 128 } },
        excludedCues: { type: 'array', maxItems: 8, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 128 } },
      },
    },
    judgmentMoves: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'prompt', 'materiality'],
        properties: {
          kind: { enum: ['CHECK', 'COMPARE', 'SEEK_COUNTEREVIDENCE', 'REQUIRE_CONDITION', 'ABSTAIN', 'ESCALATE'] },
          prompt: { type: 'string', minLength: 1, maxLength: 512 },
          materiality: { enum: ['REQUIRED', 'OPTIONAL'] },
        },
      },
    },
    evidenceRequirements: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['role', 'description', 'acceptableSourceKindIds', 'minIndependentGroups', 'requiresObjectiveObservation'],
        properties: {
          role: { enum: ['SUPPORT', 'CHALLENGE', 'MISSING_CONDITION'] },
          description: { type: 'string', minLength: 1, maxLength: 512 },
          acceptableSourceKindIds: {
            type: 'array',
            minItems: 1,
            maxItems: 8,
            uniqueItems: true,
            items: { enum: [...SourceKindSchema.options] },
          },
          minIndependentGroups: { type: 'integer', minimum: 1, maximum: 5 },
          requiresObjectiveObservation: { type: 'boolean' },
        },
      },
    },
    applicability: APPLICABILITY_JSON_SCHEMA,
    recommendedObservation: { anyOf: [{ type: 'string', minLength: 1, maxLength: 512 }, { type: 'null' }] },
  },
};

// The adapter and Cognition owner deliberately share the same structural
// schema. The adapter validates provider output early; the owner validates
// every CognitionModelPort result again before any durable write.
export const CognitionInterpretationBatchSchema = CognitionInterpretationBatchOwnerSchema;

/** The JSON Schema mirror sent in `response_format` (strict, closed, bounded). */
export const COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['interpretations'],
  properties: {
    topicSuggestions: {
      anyOf: [
        {
          type: 'array',
          maxItems: COGNITION_MODEL_OUTPUT_MAX_INTERPRETATIONS,
          uniqueItems: true,
          items: {
            type: 'string',
            minLength: 1,
            maxLength: COGNITION_ORGANIZATION_NAME_MAX_BYTES,
            description: `Nonempty trimmed name, unique after trimming; at most ${COGNITION_ORGANIZATION_NAME_MAX_BYTES} UTF-8 bytes.`,
          },
        },
        { type: 'null' },
      ],
    },
    interpretations: {
      type: 'array',
      minItems: 0,
      maxItems: COGNITION_MODEL_OUTPUT_MAX_INTERPRETATIONS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'statement',
          'type',
          'targetSpanIds',
          'sourceRevisionIds',
          'applicability',
          'allowedInfluence',
          'temporalValidity',
          'assertionStatus',
          'confidence',
          'rationaleSummary',
          'relations',
        ],
        properties: {
          statement: {
            type: 'string',
            minLength: 1,
            maxLength: COGNITION_MODEL_OUTPUT_MAX_STATEMENT_CHARS,
          },
          type: { enum: [...COGNITION_TYPES] },
          targetSpanIds: {
            type: 'array',
            minItems: 1,
            maxItems: COGNITION_MODEL_OUTPUT_MAX_REFERENCES,
            items: { type: 'string', minLength: 1 },
          },
          sourceRevisionIds: {
            type: 'array',
            maxItems: COGNITION_MODEL_OUTPUT_MAX_REFERENCES,
            items: { type: 'string', minLength: 1 },
          },
          applicability: APPLICABILITY_JSON_SCHEMA,
          allowedInfluence: {
            type: 'array',
            minItems: 1,
            maxItems: ALLOWED_INFLUENCES.length,
            items: { enum: [...ALLOWED_INFLUENCES] },
          },
          temporalValidity: TEMPORAL_VALIDITY_JSON_SCHEMA,
          assertionStatus: { enum: ['AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED'] },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          rationaleSummary: { type: 'string', maxLength: 512 },
          relations: {
            type: 'array',
            description: 'Each revisionId must be unique, even when the remaining relation fields differ.',
            maxItems: 8,
            uniqueItems: true,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['revisionId', 'kind', 'confidence', 'explanation'],
              properties: {
                revisionId: { type: 'string', minLength: 1 },
                kind: { enum: [...COGNITION_RELATION_JUDGMENT_KINDS] },
                confidence: { type: 'number', minimum: 0, maximum: 1 },
                explanation: {
                  anyOf: [{ type: 'string', maxLength: 1024, description: 'At most 1024 UTF-8 bytes.' }, { type: 'null' }],
                },
              },
            },
          },
          judgmentStandard: {
            anyOf: [
              {
                type: 'object',
                additionalProperties: false,
                required: ['payload', 'authorEvidenceSpanId', 'applicabilityEvidenceSpanIds'],
                properties: {
                  payload: JUDGMENT_STANDARD_PAYLOAD_JSON_SCHEMA,
                  authorEvidenceSpanId: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
                  applicabilityEvidenceSpanIds: {
                    type: 'array',
                    minItems: 1,
                    maxItems: COGNITION_MODEL_OUTPUT_MAX_REFERENCES,
                    uniqueItems: true,
                    items: { type: 'string', minLength: 1 },
                  },
                },
              },
              { type: 'null' },
            ],
          },
        },
      },
    },
    windowContentResult: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind'],
          properties: { kind: { enum: ['PROPOSED'] } },
        },
        ...['EVIDENCE_ONLY', 'NO_DURABLE_VALUE', 'COVERED_NO_CANDIDATE'].map((kind) => ({
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'reasonCode'],
          properties: {
            kind: { enum: [kind] },
            reasonCode: { type: 'string', pattern: COGNITION_WINDOW_REASON_CODE_PATTERN },
          },
        })),
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'reasonCode', 'revisitTrigger'],
          properties: {
            kind: { enum: ['DEFERRED'] },
            reasonCode: { type: 'string', pattern: COGNITION_WINDOW_REASON_CODE_PATTERN },
            revisitTrigger: { enum: [...COGNITION_WINDOW_REVISIT_TRIGGERS] },
          },
        },
      ],
    },
    windowBoundaryReview: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['decision', 'reasonCode', 'openClaimSpanIds', 'revisitTrigger'],
          description: [
            'WAIT_FOR_CONTEXT requires nonempty unique openClaimSpanIds and a revisitTrigger matching DEFERRED.',
            'CLOSE and KEEP_OPEN require empty openClaimSpanIds and null revisitTrigger.',
          ].join(' '),
          properties: {
            decision: { enum: ['CLOSE', 'KEEP_OPEN', 'WAIT_FOR_CONTEXT'] },
            reasonCode: { type: 'string', pattern: COGNITION_WINDOW_REASON_CODE_PATTERN },
            openClaimSpanIds: {
              type: 'array',
              maxItems: COGNITION_MODEL_OUTPUT_MAX_REFERENCES,
              uniqueItems: true,
              items: { type: 'string', minLength: 1 },
            },
            revisitTrigger: {
              anyOf: [{ enum: [...COGNITION_WINDOW_REVISIT_TRIGGERS] }, { type: 'null' }],
            },
          },
        },
        { type: 'null' },
      ],
    },
    consolidationJudgment: {
      anyOf: [
        ...['NO_CHANGE', 'PROPOSE'].map((decision) => ({
          type: 'object',
          additionalProperties: false,
          required: ['decision', 'reasonCode'],
          properties: {
            decision: { enum: [decision] },
            reasonCode: { type: 'string', pattern: COGNITION_WINDOW_REASON_CODE_PATTERN },
          },
        })),
        { type: 'null' },
      ],
    },
  },
};

type JsonSchemaObject = Record<string, unknown>;

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function interpretationProperties(schema: JsonSchemaObject): JsonSchemaObject {
  const properties = schema['properties'] as JsonSchemaObject;
  const interpretations = properties['interpretations'] as JsonSchemaObject;
  const items = interpretations['items'] as JsonSchemaObject;
  return items['properties'] as JsonSchemaObject;
}

function narrowedStringItems(values: readonly string[]): JsonSchemaObject | null {
  const allowed = uniqueStrings(values);
  return allowed.length === 0 ? null : { type: 'string', minLength: 1, enum: allowed };
}

/**
 * Per-request JSON Schema sent to the provider. The static schema above is
 * the durable output contract; this copy additionally binds identifiers and
 * types to the request window, so a provider can reject impossible references
 * before a costly repair round. Local validation remains mandatory.
 */
export function createCognitionInterpretationBatchJsonSchema(
  request: Pick<CognitionModelRequest, 'modelPurpose' | 'triggerKind' | 'allowedTypes' | 'spans' | 'candidateRevisions' | 'windowBoundaryConstraint'>,
): JsonSchemaObject {
  const schema = JSON.parse(JSON.stringify(COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA)) as JsonSchemaObject;
  const properties = interpretationProperties(schema);
  const rootProperties = schema['properties'] as JsonSchemaObject;
  const required = schema['required'] as string[];
  const interpretations = rootProperties['interpretations'] as JsonSchemaObject;
  if (request.triggerKind === 'AUTOMATIC_WINDOW') {
    required.push('windowContentResult', 'windowBoundaryReview');
    if (request.windowBoundaryConstraint === undefined) {
      rootProperties['windowBoundaryReview'] = { type: 'null' };
    } else {
      const review = rootProperties['windowBoundaryReview'] as JsonSchemaObject;
      const reviewObject = (review['anyOf'] as JsonSchemaObject[])[0];
      if (reviewObject === undefined) throw new Error('window boundary schema is missing');
      const reviewProperties = reviewObject['properties'] as JsonSchemaObject;
      if (request.windowBoundaryConstraint === 'MUST_KEEP_OPEN') {
        reviewProperties['decision'] = { enum: ['KEEP_OPEN'] };
      }
      const openClaims = reviewProperties['openClaimSpanIds'] as JsonSchemaObject;
      const spanIds = uniqueStrings(request.spans.map((span) => span.spanId));
      openClaims['items'] = { type: 'string', minLength: 1, enum: spanIds };
    }
    delete rootProperties['consolidationJudgment'];
  } else if (request.triggerKind === 'CONSOLIDATION') {
    required.push('consolidationJudgment');
    delete rootProperties['windowContentResult'];
    delete rootProperties['windowBoundaryReview'];
  } else {
    interpretations['minItems'] = 1;
    delete rootProperties['windowContentResult'];
    delete rootProperties['windowBoundaryReview'];
    delete rootProperties['consolidationJudgment'];
  }

  const allowedTypes = uniqueStrings(request.allowedTypes);
  if (allowedTypes.length > 0) {
    properties['type'] = { enum: allowedTypes };
  }

  const targetSpanItems = narrowedStringItems(request.spans.map((span) => span.spanId));
  if (targetSpanItems !== null) {
    const targetSpanIds = properties['targetSpanIds'] as JsonSchemaObject;
    targetSpanIds['items'] = targetSpanItems;
  }

  if (request.modelPurpose === 'JUDGMENT_STANDARD_EXTRACTION') {
    interpretations['minItems'] = 1;
    interpretations['maxItems'] = 1;
    properties['type'] = { enum: ['UserDecision'] };
    const judgment = properties['judgmentStandard'] as JsonSchemaObject;
    const judgmentObject = (judgment['anyOf'] as JsonSchemaObject[])[0];
    if (judgmentObject === undefined) throw new Error('judgment-standard schema is missing');
    properties['judgmentStandard'] = judgmentObject;
    const judgmentProperties = judgmentObject['properties'] as JsonSchemaObject;
    judgmentProperties['authorEvidenceSpanId'] = {
      anyOf: [targetSpanItems ?? { type: 'string', minLength: 1 }, { type: 'null' }],
    };
    const applicabilityRefs = judgmentProperties['applicabilityEvidenceSpanIds'] as JsonSchemaObject;
    if (targetSpanItems !== null) applicabilityRefs['items'] = targetSpanItems;
  } else {
    properties['judgmentStandard'] = { type: 'null' };
  }

  const sourceRevisionItems = narrowedStringItems(request.spans.map((span) => span.sourceRevisionId));
  const sourceRevisionIds = properties['sourceRevisionIds'] as JsonSchemaObject;
  if (sourceRevisionItems === null) {
    sourceRevisionIds['maxItems'] = 0;
  } else {
    sourceRevisionIds['items'] = sourceRevisionItems;
  }

  const candidateRevisionIds = uniqueStrings(request.candidateRevisions.map((candidate) => candidate.revisionId));
  const relations = properties['relations'] as JsonSchemaObject;
  if (candidateRevisionIds.length === 0) {
    relations['maxItems'] = 0;
  } else {
    relations['maxItems'] = Math.min(8, candidateRevisionIds.length);
    relations['items'] = {
      type: 'object',
      additionalProperties: false,
      required: ['revisionId', 'kind', 'confidence', 'explanation'],
      properties: {
        revisionId: { type: 'string', minLength: 1, enum: candidateRevisionIds },
        kind: { enum: [...COGNITION_RELATION_JUDGMENT_KINDS] },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
        explanation: {
          anyOf: [{ type: 'string', maxLength: 1024 }, { type: 'null' }],
        },
      },
    };
  }

  return schema;
}
