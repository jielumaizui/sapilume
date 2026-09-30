/**
 * Conversation history (P2-01D) bilingual strings, spread into the single
 * STRINGS registry by messages.ts; both languages are required per key.
 */
export const CONVERSATION_HISTORY_STRINGS = {
  historySectionTitle: { zh: '对话历史', en: 'Conversation history' },
  historySurfaceLabel: { zh: '界面', en: 'Surface' },
  historyStreamStateActive: { zh: '发现中', en: 'Discovering' },
  historyStreamStateCompleted: { zh: '发现完成', en: 'Discovery complete' },
  historyFidelityOriginalComplete: { zh: '原始完整', en: 'Original (complete)' },
  historyFidelityOriginalPartial: { zh: '原始部分', en: 'Original (partial)' },
  historyFidelityCompressed: { zh: '压缩', en: 'Compressed' },
  historyFidelityUnavailable: { zh: '不可用', en: 'Unavailable' },
  historyImportPending: { zh: '待导入', en: 'Pending import' },
  historyImportAwaiting: { zh: '待确认', en: 'Awaiting confirmation' },
  historyImportImported: { zh: '已导入', en: 'Imported' },
  historyImportSkipped: { zh: '已跳过（不可用）', en: 'Skipped (unavailable)' },
  historyRangeCounts: { zh: '事件 {imported}/{planned}', en: 'events {imported}/{planned}' },
  historyGapLabel: { zh: '缺口', en: 'Gap' },
  historyReaderDrift: {
    zh: '此会话的历史解析器已更新；旧范围暂不能安全地继续发现或导入。已有内容保留，实时采集可继续。',
    en:
      'This session’s history reader changed. Its old ranges cannot be safely discovered or imported yet. ' +
      'Existing content remains, and live capture can continue.',
  },
  historyReaderDriftDuringDiscovery: {
    zh: '发现的会话中有 {count} 个历史解析器已更新，旧范围暂不可导入；其余会话仍继续发现，实时采集不受影响。',
    en:
      'History readers changed for {count} of the listed sessions. Their old ranges cannot be imported yet; ' +
      'discovery continued for the rest, and live capture continues.',
  },
  historyHermesActiveOnly: {
    zh: 'Hermes 当前公开导出会遗漏压缩归档的原文，这段历史无法完整导入。',
    en: 'Hermes currently omits compacted original messages from its public export, so this history cannot be fully imported.',
  },
  historyHermesTurnUncorrelated: {
    zh: 'Hermes 导出消息无法与实时采集轮次精确对应，已跳过以避免重复或错归。',
    en: 'Hermes exported messages cannot be matched to live turn identities; they were skipped to avoid duplicates or wrong attribution.',
  },
  historyClineTerminalAmbiguous: {
    zh: '此用户轮次有多个可能的助手终答，原生历史无法确定应导入哪一条。',
    en: 'This user turn has multiple possible final replies; the native history cannot identify which one to import.',
  },
  historyClineIntermediateTextUnavailable: {
    zh: '这条工具调用中的助手文字无法映射为终答，已记为缺口。',
    en: 'Assistant text in this tool call cannot be mapped to a final reply and is recorded as a gap.',
  },
  historyImportRange: { zh: '导入该范围', en: 'Import this range' },
  historyImporting: { zh: '正在导入…', en: 'Importing…' },
  historyReviewCompressed: { zh: '查看压缩导入', en: 'Review compressed import' },
  historyPreviewTitle: { zh: '压缩历史导入确认', en: 'Confirm compressed history import' },
  historyConfirmContentHidden: {
    zh: '确认之前，Core 不会读取或展示这些范围的正文。确认后将按压缩内容导入，并始终如实标记为「压缩」，不会洗成原始记录。',
    en: [
      'Core reads and shows no range content before you confirm.',
      'After confirmation the compressed content is imported and always labeled honestly as Compressed — never laundered into the original record.',
    ].join(' '),
  },
  historyPreviewAgent: { zh: 'Agent 会话', en: 'Agent session' },
  historyPreviewMissing: { zh: '缺失原因', en: 'Missing reason' },
  historyPreviewCompression: { zh: '压缩来源', en: 'Compression source' },
  historyPreviewLoss: { zh: '预计损失', en: 'Estimated loss' },
  historyPreviewPlanned: { zh: '拟导入事件数', en: 'Events to import' },
  historyConfirmButton: { zh: '确认压缩导入', en: 'Confirm compressed import' },
  historyCancelButton: { zh: '取消', en: 'Cancel' },
  historyPreviewExpired: {
    zh: '该预览已过期，请重新生成。',
    en: 'This preview expired; create it again.',
  },
  historyPreviewDrifted: {
    zh: '范围信息在确认前发生变化，请重新预览。',
    en: 'The range facts changed before confirmation; preview again.',
  },
  historyOperationRunning: { zh: '导入进行中', en: 'Import running' },
  historyOperationCompleted: { zh: '导入完成', en: 'Import completed' },
  historyOperationRevoked: { zh: '导入因撤权终止', en: 'Import ended by revocation' },
  historyOperationFailed: { zh: '导入失败', en: 'Import failed' },
  historyLoadMore: { zh: '加载更多范围', en: 'Load more ranges' },
} as const;
