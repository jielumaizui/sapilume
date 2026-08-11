import {
  GardenSummaryResponseSchema,
  GlobalSearchResponseSchema,
  type GardenSummaryResponse,
  type GlobalSearchResponse,
} from '@sapilume/core/control-center/discovery-contract';
import { BrowserSessionTransport, browserSessionTransport, queryOf } from './transport';

export class DiscoveryClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  search(query: string, signal?: AbortSignal): Promise<GlobalSearchResponse> {
    return this.transport.read(
      GlobalSearchResponseSchema,
      '/api/v1/search',
      queryOf({ q: query, limit: 8 }),
      signal,
    );
  }

  gardenSummary(signal?: AbortSignal): Promise<GardenSummaryResponse> {
    return this.transport.read(
      GardenSummaryResponseSchema,
      '/api/v1/garden-summary',
      undefined,
      signal,
    );
  }
}

export const discoveryClient = new DiscoveryClient();
