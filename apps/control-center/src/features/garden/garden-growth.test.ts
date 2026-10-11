import { describe, expect, it } from 'vitest';
import type { GardenSummaryResponse } from '@sapilume/core/control-center/discovery-contract';
import { gardenGrowthDetails, gardenNodes } from './garden-growth';

const summary: GardenSummaryResponse = {
  allowedSources: 2,
  formingOperations: 3,
  formingProposals: 5,
  activeCognitions: 7,
  deliverableInfluences: 11,
  readModel: {
    schemaVersion: 1,
    ownerWatermark: 13,
    latestWrittenOwnerWatermark: 13,
    displayCacheGeneration: 2,
    permissionGeneration: 3,
    deletionGeneration: 4,
    readiness: 'CURRENT',
    backlogCount: 0,
    lastErrorCode: null,
  },
};

describe('Garden canonical summary presentation', () => {
  it('keeps each visual node bound to its distinct owner-derived scalar', () => {
    expect(gardenNodes(summary, 'en').map(({ key, value }) => [key, value])).toEqual([
      ['source', 2],
      ['candidate', 5],
      ['active', 7],
      ['influence', 11],
    ]);
  });

  it('does not merge forming operations, proposals, and deliverable influence semantics', () => {
    const details = gardenGrowthDetails({
      summary,
      locale: 'en',
      spaceName: 'the global cognition space',
      healthLabel: 'Healthy',
      healthyLabel: 'Healthy',
      inProgressLabel: 'In progress',
      limitedLabel: 'Limited',
    });
    expect(details.candidate.evidence).toBe('3 operations · 5 proposals');
    expect(details.candidate.state).toBe('In progress');
    expect(details.influence.evidence).toBe('11 deliverable influences');
    expect(details.influence.state).toBe('Healthy');
  });

  it('renders the Chinese copy and the honest idle/limited states', () => {
    const idleSummary: GardenSummaryResponse = {
      ...summary,
      allowedSources: 0,
      formingOperations: 0,
      formingProposals: 0,
      activeCognitions: 0,
      deliverableInfluences: 0,
    };
    expect(gardenNodes(idleSummary, 'zh')).toEqual([
      expect.objectContaining({ key: 'source', title: '授权来源', detail: '0 个可用来源' }),
      expect.objectContaining({ key: 'candidate', title: '候选认知', detail: '0 个待形成提案' }),
      expect.objectContaining({ key: 'active', title: '活跃认知', detail: '可追溯、可撤销' }),
      expect.objectContaining({ key: 'influence', title: '允许的影响', detail: '仅在批准范围内' }),
    ]);
    const details = gardenGrowthDetails({
      summary: idleSummary,
      locale: 'zh',
      spaceName: '全局认知空间',
      healthLabel: '健康',
      healthyLabel: '健康',
      inProgressLabel: '处理中',
      limitedLabel: '受限',
    });
    expect(details.source).toMatchObject({
      title: '授权来源',
      evidence: '0 个当前来源',
      state: '健康',
      scope: '全局认知空间',
    });
    expect(details.candidate).toMatchObject({
      evidence: '0 个操作 · 0 个提案',
      state: '健康',
    });
    expect(details.active).toMatchObject({ evidence: '0 个当前认知' });
    expect(details.influence).toMatchObject({
      title: '允许的影响',
      evidence: '0 个可交付影响',
      state: '受限',
    });
  });
});
