/**
 * Human-readable export (P2-01E) bilingual strings, spread into the single
 * STRINGS registry by messages.ts; both languages are required per key.
 */
export const EXPORT_STRINGS = {
  exportTitle: { zh: '可读导出', en: 'Human-readable export' },
  exportDescription: {
    zh: '把当前认知（可选含证据正文）导出为一组可读的 Markdown 文件，逐字节校验后原子发布。',
    en: 'Export your current cognitions — optionally with evidence content — as readable Markdown files, verified byte-for-byte and published atomically.',
  },
  exportContentLabel: { zh: '导出内容', en: 'Export content' },
  exportContentCognitionsOnly: { zh: '仅认知', en: 'Cognitions only' },
  exportContentWithEvidence: { zh: '认知 + 证据正文', en: 'Cognitions + evidence content' },
  exportEvidenceWarning: {
    zh: '包含证据正文会导出对话与文件的原文片段，请把导出的目录当作敏感数据处理。',
    en: 'Including evidence exports the original text of conversations and files; treat the exported folder as sensitive data.',
  },
  exportDestinationLabel: { zh: '目标路径', en: 'Destination path' },
  exportDestinationPlaceholder: {
    zh: '留空则写入数据目录下的 exports/',
    en: 'Leave empty to write into exports/ inside the data directory',
  },
  exportPreviewButton: { zh: '生成预览', en: 'Preview export' },
  exportPreviewCognitions: { zh: '认知 {count} 条', en: '{count} cognitions' },
  exportPreviewEvidenceSpans: { zh: '证据片段 {count} 条', en: '{count} evidence spans' },
  exportPreviewBytes: { zh: '估计约 {bytes} 字节', en: 'estimated {bytes} bytes' },
  exportConfirmButton: { zh: '确认导出', en: 'Confirm export' },
  exportWorking: { zh: '正在导出…', en: 'Exporting…' },
  exportObservationPaused: {
    zh: '自动状态查询已暂停；导出仍由 Core 管理，请手动查询后再决定下一步。',
    en: 'Automatic status checks are paused. Core still owns the export; check its status before taking another action.',
  },
  exportObservationContinues: {
    zh: '结果尚未确定，将继续查询 Core 状态。',
    en: 'The outcome is not yet known; Core status observation continues.',
  },
  exportCheckStatus: { zh: '查询导出状态', en: 'Check export status' },
  exportCancel: { zh: '取消导出', en: 'Cancel export' },
  exportCancelled: {
    zh: '导出已取消，未发布任何文件。',
    en: 'The export was cancelled; nothing was published.',
  },
  exportCompleted: { zh: '导出完成', en: 'Export completed' },
  exportPublishedAt: { zh: '已发布到', en: 'Published to' },
  exportAgain: { zh: '再导出一次', en: 'Export again' },
  exportFailedNotFound: {
    zh: '找不到该导出预览，请重新生成。',
    en: 'The export preview was not found; create it again.',
  },
  exportFailedDrifted: {
    zh: '内容在预览之后发生变化，请重新生成预览。',
    en: 'The content changed after the preview; create a fresh preview.',
  },
  exportFailedExpired: {
    zh: '该预览已过期，请重新生成。',
    en: 'This preview expired; create it again.',
  },
  exportFailedConsumed: {
    zh: '该预览已被消费，不能再次使用；这不代表导出成功。请检查目标位置后重新预览。',
    en: 'This preview was consumed and cannot be reused; this does not prove export success. Check the destination before creating a fresh preview.',
  },
  exportFailedRequestConflict: {
    zh: '同一请求的内容选择与预览不一致，请重新生成预览。',
    en: 'This request conflicts with the stored preview; create a fresh preview.',
  },
  exportFailedBusy: {
    zh: '已有导出正在进行，请等待或取消。',
    en: 'Another export is already running; wait for it or cancel it.',
  },
  exportFailedDestination: {
    zh: '目标路径无效或已存在；导出不覆盖任何已有目录。',
    en: 'The destination path is invalid or already exists; exports never overwrite.',
  },
  exportFailedDiskSpace: {
    zh: '磁盘剩余空间不足，导出未开始。',
    en: 'Not enough free disk space; the export did not start.',
  },
  exportFailedTooLarge: {
    zh: '导出内容超出安全上限。',
    en: 'The export exceeds the safety cap.',
  },
  exportFailedStale: {
    zh: '导出过程中内容发生变化，已放弃发布。',
    en: 'The content changed during the export; publication was abandoned.',
  },
  exportFailedIntegrity: {
    zh: '导出校验未通过，未发布任何文件。',
    en: 'The export failed verification; nothing was published.',
  },
  exportFailedNotRunning: {
    zh: '当前没有正在进行的导出。',
    en: 'No export is currently running.',
  },
  exportFailedInterrupted: {
    zh: '当前没有可查询的导出结果，无法确认文件是否已发布。请先检查目标位置；再次导出需要重新预览。',
    en: 'No export result is available; publication is unknown. Check the destination before creating a fresh preview.',
  },
} as const;
