import type { Locale } from '@sapilume/core/user-control-contract';

export type { Locale } from '@sapilume/core/user-control-contract';

/**
 * Single bilingual string registry. The UI never hardcodes user-facing text;
 * every key must carry both languages (parity is covered by a unit test).
 * Reason-code and status translations join this registry in later slices.
 */
export const STRINGS = {
  appName: { zh: 'Sapilume 总控中心', en: 'Sapilume Control Center' },
  loading: { zh: '正在连接本机服务…', en: 'Connecting to the local service…' },
  loadFailed: {
    zh: '无法连接 Sapilume 本机服务。请确认 core 已启动后刷新。',
    en: 'Cannot reach the Sapilume local service. Make sure core is running, then reload.',
  },
  commandFailed: {
    zh: '操作未保存，请重试。界面仍显示上一次已确认的状态。',
    en: 'The change was not saved. Try again; the screen still shows the last confirmed state.',
  },
  onboardingWelcomeTitle: { zh: '欢迎使用 Sapilume', en: 'Welcome to Sapilume' },
  bookmarkSuggestionZh: {
    zh: '建议将此 Sapilume 本机地址添加到浏览器收藏夹，便于以后打开总控中心。',
    en: '建议将此 Sapilume 本机地址添加到浏览器收藏夹，便于以后打开总控中心。',
  },
  bookmarkSuggestionEn: {
    zh: 'We recommend bookmarking this local Sapilume address so you can reopen the Control Center easily.',
    en: 'We recommend bookmarking this local Sapilume address so you can reopen the Control Center easily.',
  },
  bookmarkContinue: { zh: '我知道了，继续', en: 'Got it, continue' },
  chooseLanguageTitle: { zh: '选择界面语言', en: 'Choose your language' },
  chooseLanguageHint: {
    zh: '界面语言可随时切换，不影响对话与认知内容的语言。',
    en: 'You can switch anytime; this never changes the language of your conversations or cognition.',
  },
  finishOnboarding: { zh: '完成，进入总控中心', en: 'Finish and open the Control Center' },
  languageLabel: { zh: '语言', en: 'Language' },
  homeStatusTitle: { zh: '系统状态', en: 'System status' },
  statusHealthy: { zh: '正常', en: 'Healthy' },
  statusNeedsAttention: { zh: '需要处理', en: 'Needs attention' },
  homeAddressTitle: { zh: '本机地址', en: 'Local address' },
  homeAddressHint: {
    zh: '此地址跨重启保持稳定，可以安全收藏；地址本身不含任何秘密。',
    en: 'This address stays stable across restarts and is safe to bookmark; it carries no secrets.',
  },
  homeOnboardingRerun: { zh: '重新运行首次引导', en: 'Run first-time setup again' },
  projectsTitle: { zh: '项目', en: 'Projects' },
  projectsEmpty: {
    zh: '还没有项目。创建一个项目来限定对话、认知和 Agent 的工作范围。',
    en: 'No projects yet. Create one to scope conversations, cognition and agent work.',
  },
  projectCreatePlaceholder: { zh: '新项目名称', en: 'New project name' },
  projectCreate: { zh: '创建', en: 'Create' },
  projectCurrent: { zh: '当前', en: 'Current' },
  projectSetCurrent: { zh: '设为当前', en: 'Set as current' },
  projectRename: { zh: '重命名', en: 'Rename' },
  projectRenameSave: { zh: '保存', en: 'Save' },
  projectRenameCancel: { zh: '取消', en: 'Cancel' },
  projectNameConflict: {
    zh: '已存在同名项目，请换一个名称。',
    en: 'A project with this name already exists. Please choose another name.',
  },
  projectNameInvalid: {
    zh: '项目名称不能为空。',
    en: 'The project name cannot be empty.',
  },
  dataPrivacyTitle: { zh: '数据与隐私', en: 'Data & privacy' },
  dataUseCapture: { zh: '新对话采集', en: 'New conversation capture' },
  dataUseContext: { zh: 'Context 提供', en: 'Context delivery' },
  dataUseOn: { zh: '已开启', en: 'On' },
  dataUseOff: { zh: '已关闭', en: 'Off' },
  dataUseHint: {
    zh: '两种数据用途相互独立，默认全部关闭；只有对应功能真实可用后才会开放授权。撤销数据用途、停止任务和删除数据是三个不同动作。',
    en: 'These two data uses are independent and both stay off by default; granting opens only when the corresponding feature is real. Revoking data use, stopping a task and deleting data are three different actions.',
  },
  agentsTitle: { zh: 'Agent 接入', en: 'Agents' },
  agentPreferenceOn: { zh: '已开启接入', en: 'Enabled' },
  agentPreferenceOff: { zh: '已关闭接入', en: 'Disabled' },
  agentEnable: { zh: '开启接入', en: 'Enable' },
  agentDisable: { zh: '关闭接入', en: 'Disable' },
  agentPreferenceHint: {
    zh: '关闭接入只断开连接，不会撤销数据用途或删除历史数据。',
    en: 'Disabling only disconnects the agent; it does not revoke data uses or delete history.',
  },
  agentRebind: { zh: '重新绑定', en: 'Rebind' },
  agentDefaultProject: { zh: '默认项目', en: 'Default project' },
  agentNoDefaultProject: { zh: '未设置', en: 'Not set' },
  agentMappingsTitle: { zh: '目录映射', en: 'Directory mappings' },
  agentMappingAddPlaceholder: { zh: '目录路径，如 /Users/you/work', en: 'Directory path, e.g. /Users/you/work' },
  agentMappingAdd: { zh: '添加映射', en: 'Add mapping' },
  agentMappingRemove: { zh: '删除', en: 'Remove' },
  diagnosticsTitle: { zh: '诊断', en: 'Diagnostics' },
  diagnosticsVersion: { zh: 'Core 版本', en: 'Core version' },
  diagnosticsPendingJobs: { zh: '待处理后台任务', en: 'Pending background jobs' },
  diagnosticsFailedJobs: { zh: '失败任务', en: 'Failed jobs' },
  needsAttentionTitle: { zh: '需要处理', en: 'Needs attention' },
  needsAttentionDismiss: { zh: '忽略', en: 'Dismiss' },
  needsAttentionEmpty: { zh: '没有待处理事项。', en: 'Nothing needs your attention.' },
  agentsReprobe: { zh: '重新检测', en: 'Re-detect' },
  agentMappingHint: {
    zh: '当 Codex 在这些目录中运行时，对话归入对应项目；未映射时使用上方默认项目。',
    en: 'When Codex runs in these directories, conversations resolve to the mapped project; otherwise the default project above is used.',
  },
  agentInstalledVersion: { zh: '已安装版本', en: 'Installed version' },
  agentPluginVersion: { zh: '插件版本', en: 'Plugin version' },
  agentMcpConfigured: { zh: 'MCP 已配置', en: 'MCP configured' },
  agentMcpMissing: { zh: 'MCP 未配置', en: 'MCP not configured' },
} as const;

export type StringKey = keyof typeof STRINGS;

export function translate(key: StringKey, locale: Locale): string {
  return STRINGS[key][locale];
}

export function detectInitialLocale(): Locale {
  return typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh')
    ? 'zh'
    : 'en';
}
