import type { Locale } from '@sapilume/core/user-control-contract';

export const AGENT_STRINGS = {
  agentsDescription: {
    zh: '分别管理期望接入与实际连接；任何开关都不会替代数据用途、任务停止或删除。',
    en: 'Manage expected access and observed connection separately. No switch substitutes for data use, stopping work or deletion.',
  },
  agentsDetectedSummary: { zh: '已登记 Agent', en: 'Registered agents' },
  agentsExpectedSummary: { zh: '期望接入', en: 'Expected to connect' },
  agentsObservedSummary: { zh: '实际已连接', en: 'Observed connected' },
  agentsListLabel: { zh: 'Agent 列表', en: 'Agent list' },
  agentsEmpty: { zh: '尚未登记受支持的 Agent。', en: 'No supported agent is registered yet.' },
  agentsReprobe: { zh: '重新检测', en: 'Re-detect' },
  agentPreferenceOn: { zh: '已开启接入', en: 'Enabled' },
  agentPreferenceOff: { zh: '已关闭接入', en: 'Disabled' },
  agentEnable: { zh: '开启接入', en: 'Enable' },
  agentDisable: { zh: '关闭接入', en: 'Disable' },
  agentPreferenceHint: {
    zh: '关闭接入只断开连接，不会撤销数据用途或删除历史数据。',
    en: 'Disabling only disconnects the agent; it does not revoke data uses or delete history.',
  },
  agentConnectionPermissionBoundary: {
    zh: 'Agent 连接只控制接入状态；数据用途授权仍由 DataLifecycle 单独判断。',
    en: 'Agent connection controls access only; DataLifecycle evaluates data-use permission separately.',
  },
  agentCatalogUnavailable: { zh: '当前构建未接入', en: 'Not connected in this build' },
  agentSurfaceKinds: { zh: '原生界面', en: 'Native surfaces' },
  agentPlatformScope: { zh: '平台范围', en: 'Platform scope' },
  agentEvidenceGrade: { zh: '能力证据', en: 'Capability evidence' },
  agentEvidenceVersion: { zh: '证据版本', en: 'Evidence version' },
  agentEvidenceContract: { zh: 'Connector 合同', en: 'Connector contract' },
  agentNoConnectorContract: { zh: '尚无产品合同', en: 'No product contract yet' },
  agentPlatformLimits: { zh: '平台与能力限制', en: 'Platform and capability limits' },
  agentPermissions: { zh: '数据用途许可', en: 'Data-use permission' },
  agentCapturePermission: { zh: '新对话采集', en: 'New conversation capture' },
  agentHistoryReadPermission: { zh: '原生历史读取', en: 'Native history read' },
  agentContextPermission: { zh: 'Context 交付', en: 'Context delivery' },
  agentGapsAndRepair: { zh: '缺口与修复', en: 'Gaps and repair' },
  agentOpenGaps: { zh: '未闭合缺口', en: 'open gaps' },
  agentNoOpenGaps: { zh: '没有未闭合缺口', en: 'No open gaps' },
  agentRepair: { zh: '修复建议', en: 'Repair guidance' },
  agentNoRepairNeeded: { zh: '当前无需修复', en: 'No repair needed' },
  agentExpectedConnection: { zh: '期望接入', en: 'Expected connection' },
  agentObservedConnection: { zh: '实际连接', en: 'Observed connection' },
  agentInstalledSurfaces: { zh: '已检测接入面', en: 'Detected surfaces' },
  agentInstalledVersion: { zh: '已安装版本', en: 'Installed version' },
  agentIdeSurfaceLabel: { zh: 'IDE 扩展', en: 'IDE extension' },
  agentRebind: { zh: '重新绑定', en: 'Rebind' },
  valueInstalled: { zh: '已安装', en: 'Installed' },
  valueNotInstalled: { zh: '未安装', en: 'Not installed' },
  valueConfigured: { zh: '已配置', en: 'Configured' },
  valueNotConfigured: { zh: '未配置', en: 'Not configured' },
  valueDetected: { zh: '已检测', en: 'Detected' },
  valueNotDetected: { zh: '未检测', en: 'Not detected' },
  valueGranted: { zh: '已授权', en: 'Granted' },
  valueNotGranted: { zh: '未授权', en: 'Not granted' },
} as const;

export type AgentStringKey = keyof typeof AGENT_STRINGS;

export function translateAgent(key: AgentStringKey, locale: Locale): string {
  return AGENT_STRINGS[key][locale];
}
