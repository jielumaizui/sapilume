import { useCallback, useLayoutEffect, useRef, useState } from 'react';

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
  readonly backoffOnProcessing?: boolean;
  readonly automaticWindowMs?: number;
  readonly now?: () => number;
  readonly wait?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  readonly pageVisible?: () => boolean;
}): Promise<DurableOperationObservation<T>> {
  const now = input.now ?? (() => performance.now());
  const wait = input.wait ?? waitForPoll;
  const pageVisible = input.pageVisible ?? (() => document.visibilityState !== 'hidden');
  const deadline = now() + (input.automaticWindowMs ?? DURABLE_OPERATION_AUTOMATIC_OBSERVATION_MS);

  let backoffAttempt = 0;
  while (!input.signal.aborted) {
    if (!pageVisible()) return { kind: 'PAUSED', reason: 'PAGE_HIDDEN' };
    const delayMs = 250 * 2 ** backoffAttempt;
    if (now() + delayMs > deadline) {
      return { kind: 'PAUSED', reason: 'AUTOMATIC_WINDOW_EXHAUSTED' };
    }
    await wait(delayMs, input.signal);
    if (input.signal.aborted) return { kind: 'ABORTED' };
    if (!pageVisible()) return { kind: 'PAUSED', reason: 'PAGE_HIDDEN' };

    try {
      const receipt = await input.readReceipt(input.signal);
      if (input.signal.aborted) return { kind: 'ABORTED' };
      if (receipt.outcome === 'FINAL') return { kind: 'FINAL', receipt };
      backoffAttempt = input.backoffOnProcessing === false ? 0 : Math.min(backoffAttempt + 1, 3);
    } catch (error) {
      if (input.signal.aborted) return { kind: 'ABORTED' };
      if (input.rejectWhen?.(error) === true) return { kind: 'REJECTED', error };
      input.onTransientError(error);
      backoffAttempt = Math.min(backoffAttempt + 1, 3);
    }
  }
  return { kind: 'ABORTED' };
}

type DurableObservationState =
  | { readonly kind: 'IDLE' | 'POLLING' }
  | { readonly kind: 'PAUSED'; readonly reason: 'PAGE_HIDDEN' | 'AUTOMATIC_WINDOW_EXHAUSTED' };

/** One selected receipt, with replaceable browser reads and no operation mutations. */
export function useDurableOperationObservation<T extends ProcessingReceipt>(input: {
  readonly identity: string | null;
  readonly backoffOnProcessing?: boolean;
  readonly readReceipt: (signal: AbortSignal) => Promise<T>;
  readonly onReceipt: (receipt: T, signal: AbortSignal) => void;
  readonly onTransientError: (error: unknown) => void;
  readonly onRejected: (error: unknown) => void;
  readonly rejectWhen: (error: unknown) => boolean;
}) {
  const callbacks = useRef(input);
  const controller = useRef<AbortController | null>(null);
  const epoch = useRef(0);
  const suspended = useRef(false);
  const [cycle, setCycle] = useState(0);
  const [observation, setObservation] = useState<DurableObservationState>({ kind: 'IDLE' });
  useLayoutEffect(() => {
    callbacks.current = input;
  });

  const abortRead = useCallback(() => {
    epoch.current += 1;
    controller.current?.abort();
    controller.current = null;
  }, []);
  const stop = useCallback(() => {
    suspended.current = true;
    abortRead();
  }, [abortRead]);
  const resume = useCallback(() => {
    abortRead();
    suspended.current = false;
    setCycle((value) => value + 1);
  }, [abortRead]);

  useLayoutEffect(() => {
    void cycle;
    if (input.identity === null) {
      setObservation({ kind: 'IDLE' });
      return undefined;
    }
    let disposed = false;
    let exhausted = false;
    suspended.current = false;
    const read = async () => {
      abortRead();
      if (document.visibilityState === 'hidden') {
        setObservation({ kind: 'PAUSED', reason: 'PAGE_HIDDEN' });
        return;
      }
      const active = new AbortController();
      controller.current = active;
      const readingEpoch = epoch.current;
      const current = () => !disposed && epoch.current === readingEpoch && !active.signal.aborted;
      setObservation({ kind: 'POLLING' });
      const beganAtMs = performance.now();
      const readReceipt = async (signal: AbortSignal): Promise<T> => {
        const receipt = await callbacks.current.readReceipt(signal);
        if (current()) callbacks.current.onReceipt(receipt, signal);
        return receipt;
      };
      try {
        const initial = await readReceipt(active.signal);
        if (!current()) return;
        if (initial.outcome === 'FINAL') {
          setObservation({ kind: 'IDLE' });
          return;
        }
      } catch (error) {
        if (!current()) return;
        if (callbacks.current.rejectWhen(error)) {
          callbacks.current.onRejected(error);
          setObservation({ kind: 'IDLE' });
          return;
        }
        callbacks.current.onTransientError(error);
      }
      const result = await observeDurableOperation({
        signal: active.signal,
        readReceipt,
        automaticWindowMs: Math.max(0, DURABLE_OPERATION_AUTOMATIC_OBSERVATION_MS - (performance.now() - beganAtMs)),
        backoffOnProcessing: input.backoffOnProcessing ?? true,
        rejectWhen: (error) => callbacks.current.rejectWhen(error),
        onTransientError: (error) => {
          if (current()) callbacks.current.onTransientError(error);
        },
      });
      if (!current()) return;
      if (result.kind === 'PAUSED') {
        exhausted = result.reason === 'AUTOMATIC_WINDOW_EXHAUSTED';
        setObservation(result);
      } else {
        if (result.kind === 'REJECTED') callbacks.current.onRejected(result.error);
        setObservation({ kind: 'IDLE' });
      }
    };
    const visibilityChanged = () => {
      if (document.visibilityState === 'hidden') {
        abortRead();
        if (!exhausted && !suspended.current) setObservation({ kind: 'PAUSED', reason: 'PAGE_HIDDEN' });
      } else if (!exhausted && !suspended.current) {
        void read();
      }
    };
    document.addEventListener('visibilitychange', visibilityChanged);
    void read();
    return () => {
      disposed = true;
      abortRead();
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [abortRead, cycle, input.identity, input.backoffOnProcessing]);

  return { observation, resume, stop };
}
