import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WorkshopTimelineArtifactRow } from './WorkshopInspectorContent.js';

describe('Workshop cognition timeline rows', () => {
  it('renders localized episode facts without requiring Inspector context', () => {
    const markup = renderToStaticMarkup(
      <WorkshopTimelineArtifactRow
        locale="zh"
        artifact={{
          kind: 'EPISODE',
          episodeId: 'episode-1',
          episodeSeq: 2,
          status: 'CLOSED',
          startSeq: 10,
          endSeq: 14,
          boundaryReasonCode: 'INCOMPLETE_TURN',
          openClaimSpanIds: ['span-1'],
          processorVersion: 'p2-test',
          createdAtMs: 1,
          updatedAtMs: 2,
          closedAtMs: 2,
        }}
      />,
    );
    expect(markup).toContain('data-workshop-artifact="episode"');
    expect(markup).toContain('认知片段');
    expect(markup).toContain('已闭合');
    expect(markup).toContain('原生轮次尚未完成');
    expect(markup).not.toContain('&gt;CLOSED');
  });

  it('renders the coverage frontier and human-readable English codes', () => {
    const markup = renderToStaticMarkup(
      <WorkshopTimelineArtifactRow
        locale="en"
        artifact={{
          kind: 'COVERAGE_WINDOW',
          segmentId: 'segment-1',
          episodeId: 'episode-1',
          contractVersion: 'P2_EPISODE_V1',
          channel: 'AUTOMATIC',
          windowKind: 'HOLE',
          startSeq: 20,
          endSeq: 21,
          scanThroughSeq: 21,
          partialThroughOrdinal: 0,
          status: 'FAILED',
          resultKind: null,
          resultReasonCode: null,
          boundaryDecision: null,
          boundaryReasonCode: null,
          openClaimSpanIds: [],
          revisitTrigger: null,
          gapCode: 'MODEL_FAILED',
          createdAtMs: 3,
        }}
      />,
    );
    expect(markup).toContain('data-workshop-artifact="coverage-window"');
    expect(markup).toContain('20–21 → 21');
    expect(markup).toContain('model failed');
    expect(markup).not.toContain('MODEL_FAILED');
  });

  it('renders the frozen consolidation denominator without evidence content', () => {
    const markup = renderToStaticMarkup(
      <WorkshopTimelineArtifactRow
        locale="zh"
        artifact={{
          kind: 'CONSOLIDATION_CUT',
          cutId: 'cut-1',
          episodeId: 'episode-1',
          cutSeq: 1,
          inputRevisionIds: ['revision-1', 'revision-2'],
          evidenceSpanIds: ['span-1'],
          allowedInfluence: ['RETRIEVAL'],
          deniedAgentIds: ['agent-1'],
          createdAtMs: 4,
        }}
      />,
    );
    expect(markup).toContain('data-workshop-artifact="consolidation-cut"');
    expect(markup).toContain('整合切片 #1');
    expect(markup).toContain('输入认知 2');
    expect(markup).toContain('证据片段 1');
    expect(markup).toContain('DENY 1');
    expect(markup).not.toContain('revision-1');
  });
});
