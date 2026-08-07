import { z } from 'zod';
import {
  ALLOWED_INFLUENCES,
  AllowedInfluenceSchema,
  COGNITION_TYPES,
  CognitionModelUncertaintySchema,
  CognitionPersistenceSchema,
  CognitionRelationJudgmentKindSchema,
  CognitionScopeSchema,
  CognitionTypeSchema,
  type CognitionInterpretationBatch,
} from '../../modules/cognition/cognition-model-port.js';

/**
 * The structured-output contract of the OpenAI-compatible adapter (F1-04,
 * extended by F1-05 with the scope/AllowedInfluence/persistence proposals
 * their admission consumes, and by F1-07 with the nullable relation judgment
 * the owner verifies before any relation write). The Zod schema is the
 * validation truth after `choices[0].message.content` is JSON-parsed; the
 * JSON Schema below is sent as `response_format.json_schema.schema` so
 * OpenAI-compatible providers enforce the same shape server-side. The two
 * are pinned together by tests.
 */

export const COGNITION_MODEL_OUTPUT_MAX_INTERPRETATIONS = 8;
export const COGNITION_MODEL_OUTPUT_MAX_REFERENCES = 16;
export const COGNITION_MODEL_OUTPUT_MAX_STATEMENT_CHARS = 2000;

export const CognitionInterpretationBatchSchema = z
  .object({
    interpretations: z
      .array(
        z
          .object({
            statement: z.string().min(1).max(COGNITION_MODEL_OUTPUT_MAX_STATEMENT_CHARS),
            type: CognitionTypeSchema,
            targetSpanIds: z
              .array(z.string().min(1))
              .min(1)
              .max(COGNITION_MODEL_OUTPUT_MAX_REFERENCES),
            sourceRevisionIds: z
              .array(z.string().min(1))
              .max(COGNITION_MODEL_OUTPUT_MAX_REFERENCES),
            uncertainty: CognitionModelUncertaintySchema,
            scope: CognitionScopeSchema,
            allowedInfluence: z.array(AllowedInfluenceSchema).min(1).max(ALLOWED_INFLUENCES.length),
            persistence: CognitionPersistenceSchema,
            relation: z
              .object({
                revisionId: z.string().min(1),
                kind: CognitionRelationJudgmentKindSchema,
              })
              .strict()
              .nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(COGNITION_MODEL_OUTPUT_MAX_INTERPRETATIONS),
  })
  .strict();

/**
 * Compile-time guard: the Zod boundary stays assignable to the port contract
 * (its arrays are mutable; the port reads them as readonly).
 */
type _BatchMatchesPort =
  z.infer<typeof CognitionInterpretationBatchSchema> extends CognitionInterpretationBatch
    ? true
    : never;
const _batchMatchesPort: _BatchMatchesPort = true;
void _batchMatchesPort;

/** The JSON Schema mirror sent in `response_format` (strict, closed, bounded). */
export const COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['interpretations'],
  properties: {
    interpretations: {
      type: 'array',
      minItems: 1,
      maxItems: COGNITION_MODEL_OUTPUT_MAX_INTERPRETATIONS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'statement',
          'type',
          'targetSpanIds',
          'sourceRevisionIds',
          'uncertainty',
          'scope',
          'allowedInfluence',
          'persistence',
          'relation',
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
          uncertainty: { enum: ['LOW', 'MEDIUM', 'HIGH'] },
          scope: { enum: ['TASK_LOCAL', 'PROJECT', 'PROJECT_AGENT', 'USER_GLOBAL'] },
          allowedInfluence: {
            type: 'array',
            minItems: 1,
            maxItems: ALLOWED_INFLUENCES.length,
            items: { enum: [...ALLOWED_INFLUENCES] },
          },
          persistence: { enum: ['DURABLE', 'TASK_LOCAL'] },
          relation: {
            anyOf: [
              {
                type: 'object',
                additionalProperties: false,
                required: ['revisionId', 'kind'],
                properties: {
                  revisionId: { type: 'string', minLength: 1 },
                  kind: { enum: ['SAME', 'NARROWS', 'CONTRADICTS'] },
                },
              },
              { type: 'null' },
            ],
          },
        },
      },
    },
  },
};
