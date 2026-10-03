import { describe, expect, it } from 'vitest';
import type { GlobalSearchResponse } from '@sapilume/core/control-center/discovery-contract';
import { retrievalDegradationMessage } from './retrieval-degradation';

type Trace = NonNullable<GlobalSearchResponse['cognitionRetrieval']['trace']>;

const trace = (overrides: Partial<Trace> = {}): Trace => ({
  evaluatedAtMs: 1,
  cognitionWatermark: '1',
  contextWatermark: 1,
  eligibilityDigest: 'a'.repeat(64),
  deletionGeneration: 0,
  eligibleCount: 1,
  rejectionCounts: {
    DELIVERY_DENIED: 0,
    INFLUENCE_NOT_RETRIEVAL: 0,
    NOT_YET_EFFECTIVE: 0,
    TEMPORALLY_EXPIRED: 0,
  },
  lexicalCandidateCount: 1,
  lexicalState: 'USED',
  vectorCandidateCount: 1,
  vectorState: 'USED',
  vectorReceipt: {
    generationId: 'generation-1',
    profileId: 'embedding-1',
    profileGeneration: 1,
    modelId: 'embedding-model-1',
    dimension: 3,
    destinationFingerprint: `sha256:${'b'.repeat(64)}`,
    capabilityFingerprint: `sha256:${'c'.repeat(64)}`,
    indexPermissionId: 'permission-index',
    indexPermissionGeneration: 1,
    queryPermissionId: 'permission-query',
    queryPermissionGeneration: 1,
  },
  relationCandidateCount: 0,
  relationState: 'NOT_USED_NO_MATCHES',
  rerankCandidateCount: 1,
  rerankState: 'USED',
  rerankReceipt: null,
  ...overrides,
});

describe('retrieval degradation explanation', () => {
  it('keeps an intentional local retrieval policy quiet in both languages', () => {
    const local = trace({
      vectorState: 'DISABLED_POLICY',
      vectorCandidateCount: 0,
      vectorReceipt: null,
      rerankState: 'DISABLED_POLICY',
      rerankCandidateCount: 0,
      rerankReceipt: null,
    });
    expect(retrievalDegradationMessage(local, 'en')).toBeNull();
    expect(retrievalDegradationMessage(local, 'zh')).toBeNull();
  });

  it('stays silent when every used stage completed', () => {
    expect(retrievalDegradationMessage(trace(), 'en')).toBeNull();
  });

  it('explains a disabled Reranker even when vector retrieval succeeded', () => {
    expect(retrievalDegradationMessage(trace({ rerankState: 'DISABLED_PERMISSION' }), 'en')).toBe(
      'Remote reranking is not authorized; the local order is preserved.',
    );
  });

  it('combines independent vector and Reranker degradation without hiding either cause', () => {
    expect(
      retrievalDegradationMessage(
        trace({
          vectorState: 'DISABLED_CAPACITY',
          rerankState: 'DISABLED_STALE',
        }),
        'zh',
      ),
    ).toContain('合资格集合超过本地向量查询上限');
    expect(
      retrievalDegradationMessage(
        trace({
          vectorState: 'DISABLED_CAPACITY',
          rerankState: 'DISABLED_STALE',
        }),
        'zh',
      ),
    ).toContain('远程结果已丢弃');
  });

  it('does not call an empty result set a degraded Reranker run', () => {
    expect(
      retrievalDegradationMessage(
        trace({
          vectorState: 'USED',
          rerankState: 'NOT_USED_NO_CANDIDATES',
        }),
        'en',
      ),
    ).toBeNull();
  });
});
