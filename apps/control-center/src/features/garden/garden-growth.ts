import type { GardenSummaryResponse } from '@sapilume/core/control-center/discovery-contract';

export type GardenGrowthKey = 'source' | 'candidate' | 'active' | 'influence';

export interface GardenNode {
  readonly key: GardenGrowthKey;
  readonly step: string;
  readonly title: string;
  readonly detail: string;
  readonly value: number;
}

export interface GardenGrowthDetail {
  readonly eyebrow: string;
  readonly title: string;
  readonly description: string;
  readonly state: string;
  readonly scope: string;
  readonly evidence: string;
  readonly next: string;
  readonly boundary: string;
}

export function gardenNodes(summary: GardenSummaryResponse, locale: 'zh' | 'en'): readonly GardenNode[] {
  return [
    {
      key: 'source',
      step: '01 · ROOTS',
      title: locale === 'zh' ? '授权来源' : 'Allowed sources',
      detail: locale === 'zh' ? `${summary.allowedSources} 个可用来源` : `${summary.allowedSources} allowed sources`,
      value: summary.allowedSources,
    },
    {
      key: 'candidate',
      step: '02 · BUDS',
      title: locale === 'zh' ? '候选认知' : 'Candidate cognition',
      detail: locale === 'zh' ? `${summary.formingProposals} 个待形成提案` : `${summary.formingProposals} forming proposals`,
      value: summary.formingProposals,
    },
    {
      key: 'active',
      step: '03 · BLOOM',
      title: locale === 'zh' ? '活跃认知' : 'Active cognition',
      detail: locale === 'zh' ? '可追溯、可撤销' : 'Traceable & reversible',
      value: summary.activeCognitions,
    },
    {
      key: 'influence',
      step: '04 · LIGHT',
      title: locale === 'zh' ? '允许的影响' : 'Allowed influence',
      detail: locale === 'zh' ? '仅在批准范围内' : 'Approved scope only',
      value: summary.deliverableInfluences,
    },
  ];
}

export function gardenGrowthDetails(input: {
  readonly summary: GardenSummaryResponse;
  readonly locale: 'zh' | 'en';
  readonly spaceName: string;
  readonly healthLabel: string;
  readonly healthyLabel: string;
  readonly inProgressLabel: string;
  readonly limitedLabel: string;
}): Readonly<Record<GardenGrowthKey, GardenGrowthDetail>> {
  const { summary, locale, spaceName } = input;
  return {
    source: {
      eyebrow: 'SOURCE NODE',
      title: locale === 'zh' ? '授权来源' : 'Allowed sources',
      description: locale === 'zh' ? '只有仍在授权范围内的本地来源，才会进入新的 Run。' : 'Only local sources inside an active permission may enter a new Run.',
      state: input.healthLabel,
      scope: spaceName,
      evidence: locale === 'zh' ? `${summary.allowedSources} 个当前来源` : `${summary.allowedSources} current sources`,
      next: locale === 'zh' ? 'Agent 可按许可读取与摘要' : 'Agent may read and summarize when allowed',
      boundary:
        locale === 'zh'
          ? '来源存在不等于任何 Agent 都可使用；数据使用许可仍需单独判断。'
          : 'A source existing never means every Agent may use it; data-use permission is evaluated separately.',
    },
    candidate: {
      eyebrow: 'CANDIDATE NODE',
      title: locale === 'zh' ? '候选认知' : 'Candidate cognition',
      description:
        locale === 'zh'
          ? '证据、目标、解释和权限均可见，尚未完成的认知不会伪装成结论。'
          : 'Evidence, target, interpretation and permission remain visible; incomplete cognition is never presented as settled.',
      state: summary.formingOperations === 0 ? input.healthyLabel : input.inProgressLabel,
      scope: spaceName,
      evidence:
        locale === 'zh'
          ? `${summary.formingOperations} 个操作 · ${summary.formingProposals} 个提案`
          : `${summary.formingOperations} operations · ${summary.formingProposals} proposals`,
      next: locale === 'zh' ? '在认知工坊检查形成过程' : 'Inspect formation in Cognition Workshop',
      boundary:
        locale === 'zh'
          ? '失败、冲突与等待证据会保留原状态，不会被界面合并为成功。'
          : 'Failures, conflicts and evidence waits retain their actual state and never collapse into success.',
    },
    active: {
      eyebrow: 'COGNITION NODE',
      title: locale === 'zh' ? '活跃认知' : 'Active cognition',
      description:
        locale === 'zh'
          ? '认知蜂巢只是 Cognition owner 的阅读投影；点击可回到形成操作与精确证据。'
          : 'The Hive is only a reading projection of the Cognition owner; each item traces back to its operation and exact evidence.',
      state: input.healthyLabel,
      scope: spaceName,
      evidence: locale === 'zh' ? `${summary.activeCognitions} 个当前认知` : `${summary.activeCognitions} current cognition items`,
      next: locale === 'zh' ? '进入蜂巢检查关系' : 'Inspect relations in the Hive',
      boundary:
        locale === 'zh'
          ? '蜂巢、全文索引和阅读模型都不是权限、删除或修订真值。'
          : 'Hive, full-text index and read models are never permission, deletion or revision truth.',
    },
    influence: {
      eyebrow: 'ALLOWED INFLUENCE',
      title: locale === 'zh' ? '允许的影响' : 'Allowed influence',
      description:
        locale === 'zh' ? '影响只在批准的 Agent、目的与时间边界内发生。' : 'Influence occurs only inside the approved Agent, purpose and temporal boundaries.',
      state: summary.deliverableInfluences === 0 ? input.limitedLabel : input.healthyLabel,
      scope: spaceName,
      evidence: locale === 'zh' ? `${summary.deliverableInfluences} 个可交付影响` : `${summary.deliverableInfluences} deliverable influences`,
      next: locale === 'zh' ? '在数据与隐私中管理许可' : 'Manage permission in Data & Privacy',
      boundary: locale === 'zh' ? '连接、授权、RunStop 与 Delete 是四个不同动作。' : 'Connection, permission, RunStop and Delete are four distinct actions.',
    },
  };
}
