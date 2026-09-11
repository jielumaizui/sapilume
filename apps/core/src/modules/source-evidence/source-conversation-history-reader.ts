import {
  ConversationHistoryEventPageSchema,
  ConversationHistoryRangePageSchema,
  ConversationHistoryReaderCancelled,
  ConversationHistoryReaderDeadline,
  ConversationHistoryReaderReportInvalid,
  type ConversationHistoryEventPage,
  type ConversationHistoryRangePage,
} from './source-conversation-history-contract.js';

function reportInvalid(detail: string): never {
  throw new ConversationHistoryReaderReportInvalid(detail);
}

function validateProgress(previousCursor: string | null, nextCursor: string | null, complete: boolean, itemCount: number): void {
  if (complete && nextCursor !== null) reportInvalid('a complete page has a next cursor');
  if (!complete && (nextCursor === null || nextCursor === previousCursor || itemCount === 0)) {
    reportInvalid('an incomplete page must make non-empty cursor progress');
  }
}

export async function callHistoryReader<T>(
  signal: AbortSignal,
  deadlineAtMs: number,
  call: (callSignal: AbortSignal) => Promise<T>,
  cancellationSettlementMs?: number,
): Promise<T> {
  if (
    cancellationSettlementMs !== undefined &&
    (!Number.isSafeInteger(cancellationSettlementMs) || cancellationSettlementMs < 1 || cancellationSettlementMs > 0x7fff_ffff)
  ) {
    throw new RangeError('HISTORY_READER_CANCELLATION_BUDGET_INVALID');
  }
  if (signal.aborted) throw new ConversationHistoryReaderCancelled();
  const controller = new AbortController();
  let deadlineExpired = false;
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) controller.abort();
  const remainingMs = deadlineAtMs - Date.now();
  if (remainingMs <= 0) {
    signal.removeEventListener('abort', abort);
    throw new ConversationHistoryReaderDeadline();
  }
  const timer = setTimeout(() => {
    deadlineExpired = true;
    controller.abort();
  }, remainingMs);
  const interrupted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(deadlineExpired ? new ConversationHistoryReaderDeadline() : new ConversationHistoryReaderCancelled()),
      { once: true },
    );
  });
  if (controller.signal.aborted) {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    throw deadlineExpired ? new ConversationHistoryReaderDeadline() : new ConversationHistoryReaderCancelled();
  }
  try {
    const running = call(controller.signal);
    try {
      const result = await Promise.race([running, interrupted]);
      if (cancellationSettlementMs !== undefined && controller.signal.aborted) throw new ConversationHistoryReaderCancelled();
      return result;
    } catch (error) {
      if (cancellationSettlementMs === undefined || !controller.signal.aborted) throw error;
      const interruption = deadlineExpired ? new ConversationHistoryReaderDeadline() : new ConversationHistoryReaderCancelled();
      let settlementTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          running.then(
            () => ({ kind: 'SETTLED' as const }),
            (failure: unknown) => ({ kind: 'FAILED' as const, failure }),
          ),
          new Promise<{ kind: 'TIMEOUT' }>((resolve) => {
            settlementTimer = setTimeout(() => resolve({ kind: 'TIMEOUT' }), cancellationSettlementMs);
          }),
        ]);
        if (result.kind === 'TIMEOUT') {
          throw new AggregateError([interruption], 'HISTORY_READER_CANCELLATION_UNSETTLED');
        }
        if (result.kind === 'FAILED') {
          const failure = result.failure;
          if (failure instanceof Error && (failure.name === 'AbortError' || (failure as NodeJS.ErrnoException).code === 'ABORT_ERR')) {
            Object.defineProperty(interruption, 'cause', { value: failure });
          } else {
            throw new AggregateError([interruption, failure], 'HISTORY_READER_CANCELLATION_FAILED');
          }
        }
        throw interruption;
      } finally {
        if (settlementTimer !== undefined) clearTimeout(settlementTimer);
      }
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

export function validateHistoryRangePage(reported: unknown, previousCursor: string | null, maxBytes: number): ConversationHistoryRangePage {
  const parsed = ConversationHistoryRangePageSchema.safeParse(reported);
  if (!parsed.success) {
    reportInvalid(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'page'}: ${issue.message}`).join('; '));
  }
  const page = parsed.data;
  if (Buffer.byteLength(JSON.stringify(page), 'utf8') > maxBytes) {
    reportInvalid(`the range page exceeds ${maxBytes} UTF-8 bytes`);
  }
  validateProgress(previousCursor, page.nextCursor, page.complete, page.ranges.length);
  const keys = new Set(page.ranges.map((range) => range.nativeRangeKey));
  if (keys.size !== page.ranges.length) reportInvalid('the range page repeats a native range key');
  return page;
}

export function validateHistoryEventPage(
  reported: unknown,
  previousCursor: string | null,
  maxBytes: number,
): { page: ConversationHistoryEventPage; bytes: number } {
  const parsed = ConversationHistoryEventPageSchema.safeParse(reported);
  if (!parsed.success) {
    reportInvalid(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'page'}: ${issue.message}`).join('; '));
  }
  const page = parsed.data;
  const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
  if (bytes > maxBytes) reportInvalid(`the event page exceeds ${maxBytes} UTF-8 bytes`);
  validateProgress(previousCursor, page.nextCursor, page.complete, page.events.length);
  return { page, bytes };
}
