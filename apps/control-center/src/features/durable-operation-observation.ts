export const DURABLE_OPERATION_AUTOMATIC_OBSERVATION_MS = 60_000;

type ProcessingReceipt = { readonly outcome: 'PROCESSING' | 'FINAL' };

export type DurableOperationObservation<T extends ProcessingReceipt> =
  | { readonly kind: 'FINAL'; readonly receipt: T }
  | { readonly kind: 'REJECTED'; readonly error: unknown }
  | { readonly kind: 'PAUSED'; readonly reason: 'PAGE_HIDDEN' | 'AUTOMATIC_WINDOW_EXHAUSTED' }
  | { readonly kind: 'ABORTED' };

function waitForPoll(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const complete = () => {
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', complete);
      resolve();
    };
    const timeout = window.setTimeout(complete, delayMs);
    signal.addEventListener('abort', complete, { once: true });
  });
}

/**
 * Observes one Core-owned durable receipt for a bounded foreground window.
 * Pausing only stops browser reads; it never invents or moves operation state.
 */
export async function observeDurableOperation<T extends ProcessingReceipt>(input: {
  readonly signal: AbortSignal;
  readonly readReceipt: (signal: AbortSignal) => Promise<T>;
  readonly rejectWhen?: (error: unknown) => boolean;
  readonly onTransientError: (error: unknown) => void;
  readonly automaticWindowMs?: number;
  readonly now?: () => number;
  readonly wait?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  readonly pageVisible?: () => boolean;
}): Promise<DurableOperationObservation<T>> {
  const now = input.now ?? (() => performance.now());
  const wait = input.wait ?? waitForPoll;
  const pageVisible = input.pageVisible ?? (() => document.visibilityState !== 'hidden');
  const deadline = now() + (input.automaticWindowMs ?? DURABLE_OPERATION_AUTOMATIC_OBSERVATION_MS);

  for (let attempt = 0; !input.signal.aborted; attempt += 1) {
    if (!pageVisible()) return { kind: 'PAUSED', reason: 'PAGE_HIDDEN' };
    const delayMs = Math.min(250 * 2 ** Math.min(attempt, 3), 2_000);
    if (now() + delayMs > deadline) {
      return { kind: 'PAUSED', reason: 'AUTOMATIC_WINDOW_EXHAUSTED' };
    }
    await wait(delayMs, input.signal);
    if (input.signal.aborted) return { kind: 'ABORTED' };
    if (!pageVisible()) return { kind: 'PAUSED', reason: 'PAGE_HIDDEN' };

    try {
      const receipt = await input.readReceipt(input.signal);
      if (receipt.outcome === 'FINAL') return { kind: 'FINAL', receipt };
    } catch (error) {
      if (input.rejectWhen?.(error) === true) return { kind: 'REJECTED', error };
      input.onTransientError(error);
    }
  }
  return { kind: 'ABORTED' };
}
