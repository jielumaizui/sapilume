import type { DurableWorkRunner } from '../src/support/durable-work/durable-work-runner.js';

/** Observe the existing first pass; never start or reschedule owner work. */
export function observeFirstCapturePass(runner: DurableWorkRunner) {
  // This test-only seam observes the compiled runner's existing private method.
  const target = runner as unknown as { runLanePass(lane: string, ...args: unknown[]): Promise<number> };
  const original = target.runLanePass;
  const descriptor = Object.getOwnPropertyDescriptor(target, 'runLanePass');
  let completedAt: number | undefined;
  let failure: unknown;
  let failed = false;
  target.runLanePass = function (lane, ...args) {
    const result = original.call(this, lane, ...args);
    if (lane === 'CAPTURE' && completedAt === undefined) {
      void result.then(
        () => {
          completedAt ??= performance.now();
        },
        (error: unknown) => {
          if (!failed) {
            failed = true;
            failure = error;
          }
        },
      );
    }
    return result;
  };
  return {
    async waitUntilArrival(dueAt: number) {
      const deadline = performance.now() + 30_000;
      while (performance.now() < deadline) {
        if (failed) throw failure;
        if (completedAt !== undefined && performance.now() >= dueAt) return completedAt;
        await new Promise<void>((resolve) => setTimeout(resolve, Math.max(1, Math.min(2, Math.ceil(dueAt - performance.now())))));
      }
      throw new Error('Core-chain deadline: first CAPTURE pass and arrival phase');
    },
    close() {
      if (descriptor === undefined) Reflect.deleteProperty(target, 'runLanePass');
      else Object.defineProperty(target, 'runLanePass', descriptor);
    },
  };
}
