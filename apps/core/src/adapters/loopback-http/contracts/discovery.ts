import { z } from 'zod';
import { evidenceAnswerRetrievalMode } from '../../../modules/context/evidence-answer-contract.js';
import { GLOBAL_SEARCH_RESULT_TEXT_LIMIT } from '../../../support/read-models/global-discovery-read-model.js';
import { EvidenceAnswerResponseSchema, PackagedContextEvidenceSpansResponseSchema } from './context.js';
import { ReadModelMetaSchema } from './read-model.js';
import { LiveRetrievalTraceResponseSchema } from './retrieval-trace.js';

const SearchResultSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1).max(GLOBAL_SEARCH_RESULT_TEXT_LIMIT),
    detail: z.string().max(GLOBAL_SEARCH_RESULT_TEXT_LIMIT),
    occurredAtMs: z.number().int().nonnegative(),
  })
  .strict();

const CognitionSearchResultSchema = SearchResultSchema.extend({
  evidenceSpans: PackagedContextEvidenceSpansResponseSchema,
}).strict();

export const GlobalSearchResponseSchema = z
  .object({
    query: z.string().min(1).max(256),
    groups: z
      .object({
        cognitions: z.array(CognitionSearchResultSchema).max(20),
        sources: z.array(SearchResultSchema).max(20),
        workshopArtifacts: z
          .array(
            SearchResultSchema.extend({
              operationId: z.string().min(1),
              artifactKind: z.string().min(1),
            }).strict(),
          )
          .max(20),
      })
      .strict(),
    projections: z
      .object({
        cognitions: z.enum(['CURRENT', 'UPDATING', 'DEGRADED', 'FAILED']),
        sources: ReadModelMetaSchema,
        workshop: ReadModelMetaSchema,
      })
      .strict(),
    cognitionRetrieval: z.discriminatedUnion('state', [
      z.object({ state: z.literal('CURRENT'), trace: LiveRetrievalTraceResponseSchema }).strict(),
      z.object({ state: z.enum(['INDEX_STALE', 'UNAVAILABLE']), trace: z.null() }).strict(),
    ]),
    evidenceAnswer: EvidenceAnswerResponseSchema,
  })
  .strict()
  .superRefine((response, context) => {
    const evidence = new Map<string, string>();
    for (const span of response.groups.cognitions.flatMap((result) => result.evidenceSpans)) {
      const identity = [
        span.sourceId,
        span.sourceRevisionId,
        span.revisionSeq,
        span.fragmentOrdinal,
        span.startUtf8Byte,
        span.endUtf8Byte,
        span.quoteSha256,
      ].join('\u0000');
      const known = evidence.get(span.evidenceSpanId);
      if (known !== undefined && known !== identity) {
        context.addIssue({
          code: 'custom',
          path: ['groups', 'cognitions'],
          message: 'one evidence span ID resolved to conflicting source identities',
        });
      }
      evidence.set(span.evidenceSpanId, identity);
    }
    if (response.evidenceAnswer.kind === 'ANSWER') {
      for (const [claimIndex, claim] of response.evidenceAnswer.claims.entries()) {
        for (const [citationIndex, evidenceSpanId] of claim.evidenceSpanIds.entries()) {
          if (!evidence.has(evidenceSpanId)) {
            context.addIssue({
              code: 'custom',
              path: ['evidenceAnswer', 'claims', claimIndex, 'evidenceSpanIds', citationIndex],
              message: 'answer citation is absent from the returned exact evidence',
            });
          }
        }
      }
    }
    if (response.evidenceAnswer.kind !== 'EVIDENCE_LIST_ONLY') {
      if (response.cognitionRetrieval.state !== 'CURRENT') {
        context.addIssue({
          code: 'custom',
          path: ['evidenceAnswer'],
          message: 'an answer requires a current retrieval trace',
        });
      } else if (response.evidenceAnswer.retrievalMode !== evidenceAnswerRetrievalMode(response.cognitionRetrieval.trace)) {
        context.addIssue({
          code: 'custom',
          path: ['evidenceAnswer', 'retrievalMode'],
          message: 'answer retrieval mode does not match the executed lanes',
        });
      }
    }
  });
export type GlobalSearchResponse = z.infer<typeof GlobalSearchResponseSchema>;

export const GardenSummaryResponseSchema = z
  .object({
    allowedSources: z.number().int().nonnegative(),
    formingOperations: z.number().int().nonnegative(),
    formingProposals: z.number().int().nonnegative(),
    activeCognitions: z.number().int().nonnegative(),
    deliverableInfluences: z.number().int().nonnegative(),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type GardenSummaryResponse = z.infer<typeof GardenSummaryResponseSchema>;
