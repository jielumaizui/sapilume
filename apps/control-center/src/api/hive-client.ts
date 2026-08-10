import {
  CognitionDetailResponseSchema,
  CognitionListResponseSchema,
  HiveChangesResponseSchema,
  HiveTileResponseSchema,
  type CognitionDetailResponse,
  type CognitionListResponse,
  type HiveChangesResponse,
  type HiveTileResponse,
} from '@sapilume/core/control-center/hive-contract';
import { BrowserSessionTransport, browserSessionTransport, queryOf } from './transport';

export class HiveClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  cognitions(
    input: {
      cursor?: string | undefined;
      limit?: number | undefined;
      type?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<CognitionListResponse> {
    return this.transport.read(
      CognitionListResponseSchema,
      '/api/v1/cognitions',
      queryOf(input),
      signal,
    );
  }

  cognitionDetail(
    cognitionId: string,
    signal?: AbortSignal,
  ): Promise<CognitionDetailResponse> {
    return this.transport.read(
      CognitionDetailResponseSchema,
      `/api/v1/cognitions/${encodeURIComponent(cognitionId)}`,
      undefined,
      signal,
    );
  }

  hiveTiles(
    input: {
      minTileQ: number;
      maxTileQ: number;
      minTileR: number;
      maxTileR: number;
      limit?: number | undefined;
      edgeLimit?: number | undefined;
    },
    signal?: AbortSignal,
  ): Promise<HiveTileResponse> {
    return this.transport.read(
      HiveTileResponseSchema,
      '/api/v1/cognition-hive/tiles',
      queryOf(input),
      signal,
    );
  }

  hiveChanges(
    watermark: number,
    signal?: AbortSignal,
  ): Promise<HiveChangesResponse> {
    return this.transport.read(
      HiveChangesResponseSchema,
      '/api/v1/cognition-hive/changes',
      { watermark: String(watermark) },
      signal,
    );
  }
}

export const hiveClient = new HiveClient();
