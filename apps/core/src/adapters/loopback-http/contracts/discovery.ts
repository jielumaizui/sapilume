import { z } from 'zod';
import { ReadModelMetaSchema } from './read-model.js';
import { LiveRetrievalTraceResponseSchema } from './retrieval-trace.js';
import { PackagedContextEvidenceSpansResponseSchema } from './context.js';

const SearchResultSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(512),
  detail: z.string().max(512),
  occurredAtMs: z.number().int().nonnegative(),
}).strict();

const CognitionSearchResultSchema = SearchResultSchema.extend({
  evidenceSpans: PackagedContextEvidenceSpansResponseSchema,
}).strict();

export const GlobalSearchResponseSchema = z.object({
  query: z.string().min(1).max(256),
  groups: z.object({
    cognitions: z.array(CognitionSearchResultSchema).max(20),
    sources: z.array(SearchResultSchema).max(20),
    workshopArtifacts: z.array(SearchResultSchema.extend({
      operationId: z.string().min(1),
      artifactKind: z.string().min(1),
    }).strict()).max(20),
  }).strict(),
  projections: z.object({
    cognitions: z.enum(['CURRENT', 'UPDATING', 'DEGRADED', 'FAILED']),
    sources: ReadModelMetaSchema,
    workshop: ReadModelMetaSchema,
  }).strict(),
  cognitionRetrieval: z.discriminatedUnion('state', [
    z.object({ state: z.literal('CURRENT'), trace: LiveRetrievalTraceResponseSchema }).strict(),
    z.object({ state: z.enum(['INDEX_STALE', 'UNAVAILABLE']), trace: z.null() }).strict(),
  ]),
}).strict();
export type GlobalSearchResponse = z.infer<typeof GlobalSearchResponseSchema>;

export const GardenSummaryResponseSchema = z.object({
  allowedSources: z.number().int().nonnegative(),
  formingOperations: z.number().int().nonnegative(),
  formingProposals: z.number().int().nonnegative(),
  activeCognitions: z.number().int().nonnegative(),
  deliverableInfluences: z.number().int().nonnegative(),
  readModel: ReadModelMetaSchema,
}).strict();
export type GardenSummaryResponse = z.infer<typeof GardenSummaryResponseSchema>;
