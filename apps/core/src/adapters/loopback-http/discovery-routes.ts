import { z } from 'zod';
import { GardenSummaryResponseSchema, GlobalSearchResponseSchema } from './contracts/discovery.js';
import type { VerticalRouteContext } from './route-context.js';

const encoder = new TextEncoder();

type DiscoveryRouteContext = VerticalRouteContext<
  'cognitionLexicalIndex' | 'globalDiscoveryReadModel' | 'readModelStatus',
  'requireWebSession' | 'requestSignal'
>;

export function registerDiscoveryRoutes(context: DiscoveryRouteContext): void {
  const { app, options, requireWebSession, requestSignal, sendError } = context;

  app.get('/api/v1/search', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z
      .object({
        q: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .refine((value) => encoder.encode(value).byteLength <= 512),
        limit: z.coerce.number().int().min(1).max(20).default(8),
      })
      .strict()
      .safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'SEARCH_QUERY_INVALID');
    const results = await options.globalDiscoveryReadModel.search(parsed.data.q, parsed.data.limit, requestSignal(request));
    const { cognitionRetrieval, evidenceAnswer, ...groups } = results;
    return GlobalSearchResponseSchema.parse({
      query: parsed.data.q,
      groups,
      projections: {
        cognitions: options.cognitionLexicalIndex.projectionStatus().readiness,
        sources: options.readModelStatus.status('sources'),
        workshop: options.readModelStatus.status('workshop'),
      },
      cognitionRetrieval,
      evidenceAnswer,
    });
  });

  app.get('/api/v1/garden-summary', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return GardenSummaryResponseSchema.parse({
      ...options.globalDiscoveryReadModel.gardenSummary(),
      readModel: options.readModelStatus.status('garden'),
    });
  });
}
