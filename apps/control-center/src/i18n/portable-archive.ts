/** P2-06C portable archive strings; only durable Core facts appear in the panel. */
export const PORTABLE_ARCHIVE_STRINGS = {
  portableArchiveTitle: { zh: '加密可携归档', en: 'Encrypted portable archive' },
  portableArchiveDescription: {
    zh: '创建一份跨平台、单文件、口令加密的逻辑归档。它不包含本机凭据、Agent 连接或设备状态。',
    en: 'Create a cross-platform, single-file logical archive protected by a passphrase. It excludes device credentials, Agent connections and local state.',
  },
  portableArchiveRecovered: {
    zh: '已载入这份归档的状态与汇总。首次预览的分项明细不可用。',
    en: "This archive's saved status and totals have been loaded. Its original itemized preview is unavailable.",
  },
  portableArchiveObservationPaused: {
    zh: '已暂停自动查询；归档操作仍由 Core 管理。可手动查询最新状态。',
    en: 'Automatic status checks are paused. Core still manages the archive; you can check its latest status.',
  },
  portableArchiveDestination: { zh: '归档目标路径', en: 'Archive destination path' },
  portableArchiveDestinationPlaceholder: {
    zh: '例如 /安全位置/sapilume.sappa',
    en: 'For example: /safe-location/sapilume.sappa',
  },
  portableArchivePassphrase: { zh: '归档口令', en: 'Archive passphrase' },
  portableArchivePassphraseHint: {
    zh: '至少 12 个字符；不会保存或写入日志。',
    en: 'At least 12 characters; it is never saved or logged.',
  },
  portableArchivePreview: { zh: '创建归档预览', en: 'Create archive preview' },
  portableArchiveConfirm: { zh: '确认创建加密归档', en: 'Create encrypted archive' },
  portableArchiveFormat: { zh: '格式', en: 'Format' },
  portableArchiveCut: { zh: '冻结切点', en: 'Frozen cut' },
  portableArchiveExpiresAt: { zh: '确认截止时间', en: 'Confirmation deadline' },
  portableArchiveCompletedAt: { zh: '完成时间', en: 'Completed at' },
  portableArchiveItems: { zh: '{count} 个逻辑条目', en: '{count} logical items' },
  portableArchiveBytes: { zh: '{bytes} 字节', en: '{bytes} bytes' },
  portableArchiveContentFiles: { zh: '{count} 个内容文件', en: '{count} content files' },
  portableArchiveOwners: { zh: '归档 owners', en: 'Archive owners' },
  portableArchiveOwnerSummary: { zh: '{owner}: {count} 条记录', en: '{owner}: {count} records' },
  portableArchiveExclusions: { zh: '明确不包含', en: 'Explicit exclusions' },
  portableArchiveExclusionAgentNativeState: { zh: '原生 Agent 状态：不包含', en: 'Native Agent state: excluded' },
  portableArchiveExclusionCredentials: { zh: '凭据：不包含', en: 'Credentials: excluded' },
  portableArchiveExclusionDerivedState: {
    zh: '展示和派生状态：恢复时重建',
    en: 'Display and derived state: rebuilt on restore',
  },
  portableArchiveExclusionDeviceLocalState: { zh: '设备本地状态：不包含', en: 'Device-local state: excluded' },
  portableArchiveExclusionLocalModelArtifacts: {
    zh: '本地模型产物：按设计不存在',
    en: 'Local model artifacts: absent by design',
  },
  portableArchiveLimits: {
    zh: '安全上限：500,000 项，128 GiB 文件。',
    en: 'Safety limits: 500,000 items and a 128 GiB file.',
  },
  portableArchiveWorking: {
    zh: '正在加密、独立验证并安全发布…',
    en: 'Encrypting, independently verifying and safely publishing…',
  },
  portableArchiveCancel: { zh: '取消归档', en: 'Cancel archive' },
  portableArchiveCompleted: { zh: '归档已验证并发布。', en: 'The archive was verified and published.' },
  portableArchiveCancelled: {
    zh: '归档已取消，未发布任何文件。',
    en: 'The archive was cancelled; no file was published.',
  },
  portableArchiveExpired: {
    zh: '预览已过期，冻结资源已释放。',
    en: 'The preview expired and its frozen resources were released.',
  },
  portableArchiveFailed: {
    zh: '归档未完成，已按操作状态清理。',
    en: 'The archive did not complete; cleanup follows its durable operation state.',
  },
  portableArchiveCleanupPending: {
    zh: '归档已发布，但本地清理需要修复；系统会在下次启动时安全重试。',
    en: 'The archive was published, but local cleanup needs repair and will be retried safely at startup.',
  },
  portableArchiveCleanupRepair: {
    zh: '本地清理需要修复；系统会在下次启动时安全重试。',
    en: 'Local cleanup needs repair and will be retried safely at startup.',
  },
  portableArchiveStatusUncertain: {
    zh: '请求结果未知，操作可能已提交。请先查询此归档操作的状态，不要重复创建。',
    en: 'The request outcome is unknown and may have committed. Check this archive operation before creating again.',
  },
  portableArchiveCheckStatus: { zh: '查询归档状态', en: 'Check archive status' },
  portableArchiveAgain: { zh: '创建另一份归档', en: 'Create another archive' },
  portableArchiveStateRequested: { zh: '归档请求已接受', en: 'Archive request accepted' },
  portableArchiveStatePreparingCut: { zh: '正在准备冻结切点', en: 'Preparing the frozen cut' },
  portableArchiveStateCutReady: { zh: '等待确认', en: 'Waiting for confirmation' },
  portableArchiveStateEncrypting: { zh: '正在加密', en: 'Encrypting' },
  portableArchiveStateVerifying: { zh: '正在独立验证', en: 'Independently verifying' },
  portableArchiveStatePublishing: { zh: '正在发布', en: 'Publishing' },
  portableArchiveStateCleanup: { zh: '正在完成清理', en: 'Finalizing cleanup' },
  portableRestoreTitle: { zh: '从可携归档恢复', en: 'Restore from a portable archive' },
  portableRestoreDescription: {
    zh: '仅空安装可恢复。归档用户将替换临时引导用户；不会合并现有数据或自动重连 Agent。',
    en: [
      'Restore is available only for an empty installation.',
      'The archive user replaces the temporary bootstrap user; existing data is never merged and Agents are not rebound.',
    ].join(' '),
  },
  portableRestorePath: { zh: '归档文件路径', en: 'Archive file path' },
  portableRestorePathPlaceholder: {
    zh: '例如 /安全位置/sapilume.sappa',
    en: 'For example: /safe-location/sapilume.sappa',
  },
  portableRestorePassphrase: { zh: '归档口令', en: 'Archive passphrase' },
  portableRestorePreview: { zh: '认证并预览恢复', en: 'Authenticate and preview restore' },
  portableRestorePreviewing: { zh: '正在完整认证归档…', en: 'Fully authenticating the archive…' },
  portableRestoreSource: { zh: '来源平台', en: 'Source platform' },
  portableRestoreCompatibility: { zh: '兼容性：受支持', en: 'Compatibility: supported' },
  portableRestoreArchiveSize: { zh: '归档文件：{bytes} 字节', en: 'Archive file: {bytes} bytes' },
  portableRestoreLogicalSize: { zh: '认证逻辑数据：{bytes} 字节', en: 'Authenticated logical data: {bytes} bytes' },
  portableRestoreBootstrapReplacement: {
    zh: '临时引导用户将由归档用户替换。',
    en: 'The temporary bootstrap user will be replaced by the archive user.',
  },
  portableRestoreDiscardedRows: {
    zh: '将丢弃 {count} 条设备本地记录。',
    en: '{count} device-local rows will be discarded.',
  },
  portableRestoreRebuildRows: {
    zh: '将从 canonical owners 重建 {count} 条派生记录。',
    en: '{count} derived rows will be rebuilt from canonical owners.',
  },
  portableRestoreVectorDeferred: {
    zh: '本地 FTS、read models 与展示投影会重建；vector 不调用远程服务，需稍后重新授权后生成。',
    en: 'Local FTS, read models and display projections are rebuilt. Vectors make no remote call and remain pending until you reconfigure and authorize them.',
  },
  portableRestoreSecondPassphrase: {
    zh: '再次输入归档口令以确认',
    en: 'Enter the archive passphrase again to confirm',
  },
  portableRestoreSecondPassphraseHint: {
    zh: '口令不会缓存；Core 会重新打开并从头认证同一文件。',
    en: 'The passphrase is not cached; Core reopens and authenticates the same file from the beginning.',
  },
  portableRestoreConfirm: { zh: '确认恢复并重启', en: 'Restore and restart' },
  portableRestoreConfirming: { zh: '正在恢复并准备重启…', en: 'Restoring and preparing to restart…' },
  portableRestoreAccepted: {
    zh: '恢复已安全接管。Sapilume 正在重启，请稍后重新连接。',
    en: 'The restore was safely handed off. Sapilume is restarting; reconnect shortly.',
  },
  portableRestoreReset: { zh: '选择另一份归档', en: 'Choose another archive' },
  portableRestoreTargetNotEmpty: {
    zh: '此安装不是严格空安装，恢复已拒绝；没有“仍然继续”选项。',
    en: 'This installation is not strictly empty, so restore was refused. There is no continue-anyway option.',
  },
  portableRestoreArchiveInvalid: {
    zh: '归档认证、格式、兼容性或资源检查未通过。',
    en: 'The archive failed authentication, format, compatibility, or resource checks.',
  },
  portableRestoreLifecycleRequired: {
    zh: '可携恢复只在受 Installation Lifecycle 管理的安装中可用。',
    en: 'Portable restore is available only in an Installation Lifecycle-managed installation.',
  },
} as const;
