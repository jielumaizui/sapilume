import { afterEach, expect, it, vi } from 'vitest';
import { DurableWorkRunner } from '../src/support/durable-work/durable-work-runner.js';
import { OwnerWorkRegistry } from '../src/support/durable-work/owner-work-registry.js';
import { ApplicationAdmissionGate } from '../src/support/request-quiescence.js';
import { observeFirstCapturePass } from './core-chain-arrival-phase.js';

type RunnerSeam = { runLanePass(lane: string): Promise<number> };
const seam = (runner: DurableWorkRunner) => runner as unknown as RunnerSeam;

afterEach(() => vi.useRealTimers());

it.each([1, 41, 81, 121, 161, 201])('does not send before phase %s or the actual first CAPTURE pass', async (phase) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
  const registry = new OwnerWorkRegistry();
  const runner = new DurableWorkRunner({
    registry,
    admissionGate: new ApplicationAdmissionGate(),
    lanes: { CAPTURE: { concurrency: 1, claimLimit: 1 }, MODEL: { concurrency: 1, claimLimit: 1 }, MAINTENANCE: { concurrency: 1, claimLimit: 1 } },
    onUnexpectedFailure: () => {
      throw new Error('unexpected lane failure');
    },
  });
  const original = seam(runner).runLanePass;
  const observer = observeFirstCapturePass(runner);
  let arrival: number | undefined;
  // A delayed first timer registration models the observed nominal/actual phase mismatch.
  await vi.advanceTimersByTimeAsync(8);
  runner.start(250, { lanes: ['CAPTURE'], initialPass: false });
  const ready = observer.waitUntilArrival(250 + phase).then(() => {
    arrival = performance.now();
  });
  await vi.advanceTimersByTimeAsync(249);
  expect(arrival).toBeUndefined();
  await vi.advanceTimersByTimeAsync(Math.max(2, phase - 6));
  await ready;
  expect(arrival).toBeGreaterThanOrEqual(Math.max(258, 250 + phase));
  observer.close();
  expect(seam(runner).runLanePass).toBe(original);
  await runner.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('requires completion, propagates a failed pass, and does not invoke the runner', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let finish!: (count: number) => void;
  const runLanePass = vi.fn(
    () =>
      new Promise<number>((resolve) => {
        finish = resolve;
      }),
  );
  const runner = { runLanePass } as unknown as DurableWorkRunner;
  const observer = observeFirstCapturePass(runner);
  let ready = false;
  const wait = observer.waitUntilArrival(1).then(() => {
    ready = true;
  });
  await vi.advanceTimersByTimeAsync(5);
  expect(runLanePass).not.toHaveBeenCalled();
  const pass = seam(runner).runLanePass('CAPTURE');
  await vi.advanceTimersByTimeAsync(5);
  expect(ready).toBe(false);
  finish(0);
  await pass;
  await vi.advanceTimersByTimeAsync(2);
  await wait;
  expect(runLanePass).toHaveBeenCalledTimes(1);
  observer.close();
  expect(seam(runner).runLanePass).toBe(runLanePass);
  const error = new Error('original pass failed');
  const failed = { runLanePass: () => Promise.reject(error) } as unknown as DurableWorkRunner;
  const failedObserver = observeFirstCapturePass(failed);
  await expect(seam(failed).runLanePass('CAPTURE')).rejects.toBe(error);
  await expect(failedObserver.waitUntilArrival(1)).rejects.toBe(error);
  failedObserver.close();
});

it.each([undefined, null, false, 0, ''])('retains the first rejected pass even when its reason is %s', async (failure) => {
  const runLanePass = vi.fn().mockRejectedValueOnce(failure).mockRejectedValueOnce(new Error('later failure'));
  const runner = { runLanePass } as unknown as DurableWorkRunner;
  const observer = observeFirstCapturePass(runner);
  try {
    await expect(seam(runner).runLanePass('CAPTURE')).rejects.toBe(failure);
    await expect(seam(runner).runLanePass('CAPTURE')).rejects.toThrow('later failure');
    await expect(observer.waitUntilArrival(0)).rejects.toBe(failure);
  } finally {
    observer.close();
  }
  expect(seam(runner).runLanePass).toBe(runLanePass);
});
