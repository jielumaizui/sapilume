import type { Locale } from '@sapilume/core/user-control-contract';

export type { Locale } from '@sapilume/core/user-control-contract';

/**
 * Single bilingual string registry. The UI never hardcodes user-facing text;
 * every key must carry both languages (parity is covered by a unit test).
 * Reason-code and status translations join this registry in later slices.
 */
export const STRINGS = {
  appName: { zh: 'Sapilume 总控中心', en: 'Sapilume Control Center' },
  appTagline: { zh: '认知，在本机安静生长', en: 'Cognition, growing quietly on your Mac' },
  skipToContent: { zh: '跳到主要内容', en: 'Skip to main content' },
  localCoreLabel: { zh: '本机 Core', en: 'Local Core' },
  localCoreConnected: { zh: '已连接', en: 'Connected' },
  sidebarProjectLabel: { zh: '当前项目', en: 'Current project' },
  sidebarNoProject: { zh: '尚未创建项目', en: 'No project yet' },
  routeLoading: { zh: '正在打开页面…', en: 'Opening page…' },
  routeFailed: {
    zh: '页面模块未能加载。当前会话没有被修改。',
    en: 'The page module could not load. Your current session was not changed.',
  },
  routeRetry: { zh: '重新加载页面', en: 'Reload page' },
  notFoundTitle: { zh: '找不到这个页面', en: 'Page not found' },
  notFoundBody: {
    zh: '这个地址不是当前 F0 总控中心的正式页面。',
    en: 'This address is not a current F0 Control Center page.',
  },
  notFoundHome: { zh: '返回晨光花园', en: 'Return to Lumen Garden' },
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
  gardenDawnLine1: { zh: '晨光已至，认知', en: 'Morning has arrived; cognition' },
  gardenDawnLine2: { zh: '正有序生长。', en: 'grows in measured order.' },
  gardenMoonLine1: { zh: '梦境渐退，心智', en: 'Dreams recede; the mind' },
  gardenMoonLine2: { zh: '正悄然成形。', en: 'quietly takes shape.' },
  gardenWelcomeBody: {
    zh: 'Sapilume 已在本机守候。先连接真实工作空间；认知能力会在下一阶段接入后从这里生长。',
    en: 'Sapilume is ready on this Mac. Start with a real workspace; cognition will grow here once the next phase is connected.',
  },
  cognitionFlowTitle: { zh: '认知生长流', en: 'Cognition growth' },
  cognitionWaiting: {
    zh: '尚未开始 · 等待认知能力接入',
    en: 'Not started · Waiting for cognition capabilities',
  },
  cognitionStageSource: { zh: '来源', en: 'Source' },
  cognitionStageUnderstand: { zh: '理解', en: 'Understand' },
  cognitionStageRefine: { zh: '提炼', en: 'Refine' },
  cognitionStageShare: { zh: '共享', en: 'Share' },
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
  backupTitle: { zh: '备份与恢复', en: 'Backup & restore' },
  backupHint: {
    zh: '备份整体加密，密钥只保存在本机钥匙串，归档不含任何密钥。恢复会用备份替换当前数据；替换前的当前数据库会保留为 .pre-restore 副本。',
    en: 'Backups are fully encrypted; the key stays in this Mac’s Keychain and no secrets enter the archive. Restoring replaces current data with the backup; the current database is kept as a .pre-restore copy.',
  },
  backupCreate: { zh: '创建备份', en: 'Create backup' },
  backupCreated: { zh: '备份已创建：', en: 'Backup created: ' },
  backupActivityLogWarning: {
    zh: '备份文件已成功创建，但本次操作日志未能保存。请查看“需要处理”；若未显示，运行 sapilume doctor。',
    en: 'The backup file was created, but its activity record could not be saved. Check Needs attention; if no issue appears, run sapilume doctor.',
  },
  backupPathPlaceholder: { zh: '备份文件路径（.sapbk）', en: 'Backup file path (.sapbk)' },
  backupRestore: { zh: '从备份恢复', en: 'Restore from backup' },
  backupRestoreConfirm: {
    zh: '恢复会用备份内容替换当前 Sapilume 数据。确定继续？',
    en: 'Restoring replaces the current Sapilume data with the backup. Continue?',
  },
  backupRestoreConfirmButton: { zh: '确认恢复', en: 'Confirm restore' },
  backupRestoreCancel: { zh: '取消', en: 'Cancel' },
  backupRestoreOldDataWarning: {
    zh: '当前数据库不可读，备份之后发生的删除无法识别，恢复可能重新引入已删除的旧数据；恢复后数据用途保持关闭。',
    en: 'The current database is unreadable, so deletions made after the backup cannot be honored and restore may reintroduce deleted old data. Data uses stay off after the restore.',
  },
  backupRestoreOldDataButton: { zh: '我了解风险，继续恢复', en: 'I understand, restore anyway' },
  backupRestored: { zh: '恢复完成。', en: 'Restore complete.' },
  backupFailedKeyMissing: {
    zh: '本机没有备份密钥，无法恢复。',
    en: 'No backup key exists on this Mac, so restore is impossible.',
  },
  backupFailedKeyInvalid: {
    zh: '本机钥匙串中的备份密钥已损坏。可在“钥匙串访问”中删除 com.sapilume.backup 项以重置（既有备份将无法再恢复）。',
    en: 'The backup key in this Mac’s Keychain is corrupt. Delete the com.sapilume.backup item in Keychain Access to reset it (existing backups stay unrestorable).',
  },
  backupFailedArchiveInvalid: {
    zh: '备份文件无效、已损坏，或不属于本机的备份密钥。',
    en: 'The backup file is invalid or corrupted, or it was created under a different backup key.',
  },
  backupFailedIncompatible: {
    zh: '备份来自更新版本的 Sapilume，请先升级。',
    en: 'The backup comes from a newer Sapilume build; update first.',
  },
  backupFailedPath: { zh: '备份路径无效。', en: 'The backup path is invalid.' },
  backupBusy: {
    zh: '另一个备份或恢复操作正在进行，请稍候。',
    en: 'Another backup or restore operation is in progress; try again shortly.',
  },
  backupRestoredReloadFailed: {
    zh: '恢复已完成，但界面刷新失败；请重新加载页面。',
    en: 'The restore completed, but refreshing the view failed; reload the page.',
  },
  settingsAppearanceTitle: { zh: '界面外观', en: 'Appearance' },
  settingsThemeLabel: { zh: '主题', en: 'Theme' },
  settingsThemeSystem: { zh: '跟随系统', en: 'Follow system' },
  settingsThemeDawn: { zh: '晨光', en: 'Dawn' },
  settingsThemeMoon: { zh: '月光', en: 'Moon' },
  settingsMotionLabel: { zh: '动态效果', en: 'Motion' },
  settingsMotionSystem: { zh: '跟随系统', en: 'Follow system' },
  settingsMotionReduced: { zh: '减少动态效果', en: 'Reduce motion' },
  settingsTextScaleLabel: { zh: '界面字号', en: 'Text size' },
  settingsLanguageTitle: { zh: '界面语言', en: 'Interface language' },
  settingsAddressTitle: { zh: '稳定地址', en: 'Stable address' },
  settingsScopeHint: {
    zh: '这些偏好只影响当前浏览器中的界面，不改变 Project、Agent、权限或认知数据。',
    en: 'These preferences affect only this browser interface. They do not change Projects, Agents, permissions or cognition data.',
  },
  refreshFailed: {
    zh: '状态刷新失败；页面保留上一次由 Core 确认的快照。',
    en: 'State refresh failed; the page keeps the last snapshot confirmed by Core.',
  },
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
