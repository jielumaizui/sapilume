// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDurableOperationObservation } from './durable-operation-observation';

type Receipt = { outcome: 'PROCESSING' | 'FINAL'; id: string };
const processing: Receipt = { outcome: 'PROCESSING', id: 'operation-a' };
const final: Receipt = { outcome: 'FINAL', id: 'operation-a' };
const rejected = new Error('receipt access rejected');
const readReceipt = vi.fn<(signal: AbortSignal) => Promise<Receipt>>();
const onReceipt = vi.fn();
const onTransientError = vi.fn();
const onRejected = vi.fn();
function Harness({ identity, backoffOnProcessing = true }: { identity: string | null; backoffOnProcessing?: boolean }) {
  const { observation, resume, stop } = useDurableOperationObservation({
    identity,
    backoffOnProcessing,
    readReceipt,
    onReceipt,
    onTransientError,
    onRejected,
    rejectWhen: (error) => error === rejected,
  });
  return (
    <>
      <output>{observation.kind === 'PAUSED' ? observation.reason : observation.kind}</output>
      <button type="button" onClick={resume}>
        Continue observation
      </button>
      <button type="button" onClick={stop}>
        Stop local observation
      </button>
    </>
  );
}

describe('one selected durable receipt across browser lifecycle', () => {
  let root: Root;
  let container: HTMLDivElement;
  let visible: boolean;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    visible = true;
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (visible ? 'visible' : 'hidden'));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    readReceipt.mockResolvedValue(processing);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const render = async (identity: string | null = 'selected-a', backoffOnProcessing = true) => {
    await act(async () => root.render(<Harness identity={identity} backoffOnProcessing={backoffOnProcessing} />));
  };
  const visibility = async (next: boolean) => {
    await act(async () => {
      visible = next;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  };
  const press = async (text: string) => {
    const button = [...container.querySelectorAll('button')].find((entry) => entry.textContent === text);
    if (button === undefined) throw new Error('Missing observation action');
    await act(async () => button.click());
  };

  it('reads immediately, then uses the bounded observer until the actual final receipt', async () => {
    readReceipt.mockResolvedValueOnce(processing).mockResolvedValue(final);
    await render();
    expect(readReceipt).toHaveBeenCalledTimes(1);
    expect(onReceipt.mock.calls[0]?.[0]).toEqual(processing);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(readReceipt).toHaveBeenCalledTimes(2);
    expect(onReceipt.mock.lastCall?.[0]).toEqual(final);
    expect(container.querySelector('output')?.textContent).toBe('IDLE');
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(readReceipt).toHaveBeenCalledTimes(2);
  });

  it('observes archive completion at the next steady interval without changing the default cadence', async () => {
    readReceipt.mockResolvedValueOnce(processing).mockResolvedValueOnce(processing).mockResolvedValue(final);
    await render('selected-archive', false);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(readReceipt).toHaveBeenCalledTimes(3);
    expect(onReceipt.mock.lastCall?.[0]).toEqual(final);
    expect(container.querySelector('output')?.textContent).toBe('IDLE');
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(readReceipt).toHaveBeenCalledTimes(3);
  });

  it('starts no read for an unselected object or hidden page and re-reads on visibility', async () => {
    await render(null);
    expect(readReceipt).not.toHaveBeenCalled();
    visible = false;
    await render();
    expect(readReceipt).not.toHaveBeenCalled();
    expect(container.querySelector('output')?.textContent).toBe('PAGE_HIDDEN');
    await visibility(true);
    expect(readReceipt).toHaveBeenCalledTimes(1);
    await visibility(false);
    expect(readReceipt.mock.calls[0]?.[0].aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(readReceipt).toHaveBeenCalledTimes(1);
    readReceipt.mockResolvedValue(final);
    await visibility(true);
    expect(readReceipt).toHaveBeenCalledTimes(2);
    expect(onReceipt.mock.lastCall?.[0]).toEqual(final);
  });

  it('keeps the original sixty-second exhaustion paused across hide/show until explicit continuation', async () => {
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(container.querySelector('output')?.textContent).toBe('AUTOMATIC_WINDOW_EXHAUSTED');
    const count = readReceipt.mock.calls.length;
    expect(count).toBeGreaterThan(1);
    expect(count).toBeLessThan(40);
    await visibility(false);
    await visibility(true);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(readReceipt).toHaveBeenCalledTimes(count);
    expect(container.querySelector('output')?.textContent).toBe('AUTOMATIC_WINDOW_EXHAUSTED');
    readReceipt.mockResolvedValue(final);
    await press('Continue observation');
    expect(readReceipt).toHaveBeenCalledTimes(count + 1);
    expect(onReceipt.mock.lastCall?.[0]).toEqual(final);
  });

  it.each(['success', 'failure'] as const)('ignores a late %s from the previous selected object', async (outcome) => {
    let complete!: (value: Receipt) => void;
    let fail!: (error: unknown) => void;
    readReceipt.mockImplementationOnce(
      () =>
        new Promise<Receipt>((resolve, reject) => {
          complete = resolve;
          fail = reject;
        }),
    );
    await render();
    const oldSignal = readReceipt.mock.calls[0]![0];
    const next: Receipt = { outcome: 'FINAL', id: 'operation-b' };
    readReceipt.mockResolvedValue(next);
    await render('selected-b');
    expect(oldSignal.aborted).toBe(true);
    await act(async () => {
      if (outcome === 'success') complete(final);
      else fail(rejected);
    });
    expect(onReceipt).toHaveBeenCalledTimes(1);
    expect(onReceipt.mock.lastCall?.[0]).toEqual(next);
    expect(onTransientError).not.toHaveBeenCalled();
    expect(onRejected).not.toHaveBeenCalled();
  });

  it('stops only local reads while a command settles, then resumes with a fresh receipt', async () => {
    await render();
    await press('Stop local observation');
    expect(readReceipt.mock.calls[0]![0].aborted).toBe(true);
    await visibility(false);
    await visibility(true);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(readReceipt).toHaveBeenCalledTimes(1);
    readReceipt.mockResolvedValue(final);
    await press('Continue observation');
    expect(readReceipt).toHaveBeenCalledTimes(2);
    expect(onReceipt.mock.lastCall?.[0]).toEqual(final);
  });

  it('stops definite rejection and retries only reads after a transient failure', async () => {
    readReceipt.mockRejectedValueOnce(rejected);
    await render();
    expect(onRejected).toHaveBeenCalledWith(rejected);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(readReceipt).toHaveBeenCalledTimes(1);
    const network = new Error('temporary network failure');
    readReceipt.mockRejectedValueOnce(network).mockResolvedValue(final);
    await press('Continue observation');
    expect(onTransientError).toHaveBeenCalledWith(network);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(onReceipt.mock.lastCall?.[0]).toEqual(final);
    expect(onRejected).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-flight read on unmount and removes visibility work', async () => {
    let finish!: (value: Receipt) => void;
    readReceipt.mockImplementationOnce(
      () =>
        new Promise<Receipt>((resolve) => {
          finish = resolve;
        }),
    );
    await render();
    const signal = readReceipt.mock.calls[0]![0];
    await act(async () => root.render(null));
    expect(signal.aborted).toBe(true);
    await act(async () => finish(final));
    await visibility(false);
    await visibility(true);
    expect(readReceipt).toHaveBeenCalledTimes(1);
    expect(onReceipt).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
