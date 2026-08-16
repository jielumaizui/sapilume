import type {
  ConversationHistoryRangeRecord,
  ConversationHistoryRangeReport,
  HistoryImportPreviewDisplayRange,
} from './source-conversation-history-contract.js';

export function sameHistoryRangeReport(
  range: ConversationHistoryRangeRecord,
  report: ConversationHistoryRangeReport,
): boolean {
  return range.fidelity === report.fidelity &&
    range.missingReason === report.missingReason &&
    range.compressionSource === report.compressionSource &&
    range.estimatedLossNote === report.estimatedLossNote &&
    range.plannedEventCount === report.plannedEventCount &&
    (range.contentSha256 === null || range.contentSha256 === report.contentSha256) &&
    (range.contentSha256 === null || range.contentByteLength === report.contentByteLength);
}

export function historyRangeCutFacts(
  ranges: readonly ConversationHistoryRangeRecord[],
) {
  return ranges.map((range) => ({
    ...historyRangeDisplayFacts([range])[0]!,
    contentSha256: range.contentSha256,
    contentByteLength: range.contentByteLength,
  }));
}

export function historyRangeDisplayFacts(
  ranges: readonly ConversationHistoryRangeRecord[],
): HistoryImportPreviewDisplayRange[] {
  return ranges.map((range) => ({
    nativeRangeKey: range.nativeRangeKey,
    fidelity: range.fidelity,
    missingReason: range.missingReason,
    compressionSource: range.compressionSource,
    estimatedLossNote: range.estimatedLossNote,
    plannedEventCount: range.plannedEventCount,
  }));
}
