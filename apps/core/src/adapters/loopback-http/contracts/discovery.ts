import { z } from 'zod';
import { ReadModelMetaSchema } from './read-model.js';

const SearchResultSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(512),
  detail: z.string().max(512),
  occurredAtMs: z.number().int().nonnegative(),
}).strict();

export const GlobalSearchResponseSchema = z.object({
  query: z.string().min(1).max(256),
  groups: z.object({
    cognitions: z.array(SearchResultSchema).max(20),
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
