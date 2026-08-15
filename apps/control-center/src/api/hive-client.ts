import {
  CognitionDetailResponseSchema,
  CognitionListResponseSchema,
  CognitionMocNodeDetailResponseSchema,
  CognitionMocNodesResponseSchema,
  HiveTileResponseSchema,
  type CognitionDetailResponse,
  type CognitionListResponse,
  type CognitionMocNodeDetailResponse,
  type CognitionMocNodesResponse,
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

  cognitionMoc(
    input: { cursor?: string | undefined; limit?: number | undefined } = {},
    signal?: AbortSignal,
  ): Promise<CognitionMocNodesResponse> {
    return this.transport.read(
      CognitionMocNodesResponseSchema,
      '/api/v1/cognition-hive/moc',
      queryOf(input),
      signal,
    );
  }

  cognitionMocNode(
    nodeKind: 'TOPIC' | 'COLLECTION',
    nodeId: string,
    input: {
      membershipCursor?: string | undefined;
      collectionRelationCursor?: string | undefined;
      limit?: number | undefined;
    } = {},
    signal?: AbortSignal,
  ): Promise<CognitionMocNodeDetailResponse> {
    return this.transport.read(
      CognitionMocNodeDetailResponseSchema,
      `/api/v1/cognition-hive/moc/${nodeKind}/${encodeURIComponent(nodeId)}`,
      queryOf(input),
      signal,
    );
  }

}

export const hiveClient = new HiveClient();
