// Observes the direct benchmark owner; the existing platform owner alone retires children.
import assert from 'node:assert/strict';
import fs from 'node:fs';

export function errorRecord(error, seen = new WeakSet()) {
  if (error instanceof Error && seen.has(error)) return { name: 'CircularErrorReference', message: 'Error already recorded' };
  if (error instanceof Error) seen.add(error);
  const scalar = (value) => (value == null || ['string', 'number', 'boolean'].includes(typeof value) ? (value ?? null) : '<non-scalar>');
  let message;
  try {
    message = error instanceof Error ? error.message : String(error);
  } catch {
    message = '<unprintable thrown value>';
  }
  return {
    name: error instanceof Error ? error.name : typeof error,
    message,
    stack: error instanceof Error && typeof error.stack === 'string' ? error.stack : null,
    code: scalar(error?.code),
    signal: scalar(error?.signal),
    exitCode: scalar(error?.exitCode),
    cause: error instanceof Error && error.cause !== undefined ? errorRecord(error.cause, seen) : null,
    errors: error instanceof AggregateError ? [...error.errors].map((item) => errorRecord(item, seen)) : null,
  };
}

export function reportBenchmarkError(error, write = (text) => fs.writeSync(2, text)) {
  try {
    write(JSON.stringify(errorRecord(error)) + '\n');
  } catch (writeError) {
    throw new AggregateError([error, writeError], 'Benchmark failure and stderr write failed');
  }
}

function throwErrors(errors, message) {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, message);
}

export function processResultError(result, segment) {
  if (result.error != null) return result.error;
  if (result.signal != null)
    return Object.assign(new Error(`Benchmark command terminated by ${result.signal}`), { code: 'COMMAND_SIGNAL', signal: result.signal });
  if (!Number.isSafeInteger(result.status) || result.status < 0)
    return Object.assign(new Error('Benchmark command returned no exit status'), { code: 'COMMAND_STATUS' });
  // A segment's nonzero status must reach canonical validateSegment, which alone
  // recognizes the exact historical R03 baseline resource failure. No new whitelist.
  if (!segment && result.status !== 0)
    return Object.assign(new Error(`Benchmark command exited ${result.status}`), { code: 'COMMAND_EXIT', exitCode: result.status });
  return null;
}

export function persistRetiredResult(output, result, { segment = false, boundaryError = null, writeFile = fs.writeFileSync } = {}) {
  const primary = processResultError(result, segment),
    errors = primary === null ? [] : [primary];
  if (boundaryError !== null && boundaryError !== primary) errors.push(boundaryError);
  const receipt = {
    exitCode: result.status,
    signal: result.signal ?? null,
    error: result.error?.message ?? null,
    errorDetail: result.error == null ? null : errorRecord(result.error),
    timedOut: result.error?.code === 'ETIMEDOUT',
    cleanupStatus: 'PASS',
    activeAfterCleanup: 0,
    ownerInvoked: true,
    // The existing owner does not report whether spawn obtained a PID (e.g. ENOENT).
    // Its return proves absence of an active group, not that a process was started.
    processStarted: 'NOT_REPORTED_BY_CANONICAL_OWNER',
    retirement: 'CONFIRMED',
    retirementBasis: 'CANONICAL_OWNER_RETURNED_WITH_NO_ACTIVE_PROCESS_GROUP',
    boundaryError: boundaryError === null ? null : errorRecord(boundaryError),
  };
  try {
    writeFile(output + '.log', result.stdout + '\n' + result.stderr, { flag: 'wx' });
  } catch (error) {
    errors.push(error);
  }
  try {
    writeFile(output + '.process.json', JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  } catch (error) {
    errors.push(error);
  }
  throwErrors(errors, 'Benchmark command and/or retired result writes failed');
  return receipt;
}

export function persistUnknownRetirement(output, primary, writeFile = fs.writeFileSync) {
  const receipt = {
    exitCode: null,
    error: errorRecord(primary),
    timedOut: null,
    ownerInvoked: true,
    processStarted: 'NOT_REPORTED_BY_CANONICAL_OWNER',
    cleanupStatus: 'UNKNOWN',
    activeAfterCleanup: null,
    retirement: 'UNKNOWN',
    retirementBasis: 'CANONICAL_OWNER_THROWN',
  };
  const errors = [primary];
  try {
    writeFile(output + '.process.json', JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  } catch (error) {
    errors.push(error);
  }
  throwErrors(errors, 'Benchmark process retirement unproven and receipt write failed');
}

export function persistBenchmarkFailure(save, details, primary) {
  try {
    const failureDetail = errorRecord(primary);
    save('failure.json', { ...details, failure: failureDetail.message, failureDetail, status: 'FAILED' });
  } catch (error) {
    throw new AggregateError([primary, error], 'Benchmark failed and failure receipt could not be written');
  }
}

// This watcher never launches/kills/reaps a process. Its only action is aborting
// the awaited canonical owner, which remains responsible for close/group absence.
export function watchBenchmarkOwner(onStop, options = {}) {
  const proc = options.process ?? process;
  const parentPidText = options.parentPidText ?? proc.env.SAPILUME_BENCHMARK_OWNER_PID;
  const interval = options.setInterval ?? setInterval,
    clear = options.clearInterval ?? clearInterval;
  assert.equal(typeof parentPidText, 'string', 'explicit benchmark owner PID required');
  assert.match(parentPidText, /^[1-9]\d*$/, 'invalid benchmark owner PID');
  const parentPid = Number(parentPidText);
  assert(Number.isSafeInteger(parentPid) && parentPid > 1, 'invalid benchmark owner PID');
  const inspect = () => {
    assert.equal(proc.ppid, parentPid, 'direct benchmark parent changed');
    proc.kill(parentPid, 0);
  };
  inspect();
  let stopped = false,
    closed = false,
    firstError = null,
    timer;
  const handlers = new Map();
  const stop = (error) => {
    if (stopped || closed) return;
    stopped = true;
    firstError = error;
    proc.exitCode = 1;
    onStop(error);
  };
  const poll = () => {
    if (!stopped && !closed) {
      try {
        inspect();
      } catch (error) {
        stop(error);
      }
    }
  };
  try {
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      const handler = () => stop(Object.assign(new Error(`Benchmark interrupted by ${name}`), { code: 'DRIVER_SIGNAL', signal: name }));
      handlers.set(name, handler);
      proc.on(name, handler);
    }
    timer = interval(poll, 200);
    timer.unref?.();
  } catch (error) {
    if (timer !== undefined) clear(timer);
    for (const [name, handler] of handlers) proc.removeListener(name, handler);
    throw error;
  }
  return {
    assertRunning() {
      assert.equal(closed, false, 'benchmark owner watch already closed');
      poll();
      if (firstError !== null) throw firstError;
    },
    close() {
      if (closed) return;
      closed = true;
      clear(timer);
      for (const [name, handler] of handlers) proc.removeListener(name, handler);
    },
    export() {
      return {
        schema: 'sapilume.benchmark-parent-watch.v1',
        parentPid,
        pollIntervalMs: 200,
        directParent: true,
        closed,
        stopped,
        firstError: firstError === null ? null : errorRecord(firstError),
      };
    },
  };
}

export function createBenchmarkProcessOwner(runCommand, options = {}) {
  assert.equal(typeof runCommand, 'function', 'canonical command owner required');
  const controller = new AbortController();
  const watch = watchBenchmarkOwner((error) => controller.abort(error), options);
  return {
    assertRunning: watch.assertRunning,
    close: watch.close,
    export: watch.export,
    async run(executable, args, { cwd, env, timeout, output, segment = false }) {
      watch.assertRunning(); // Failure here invokes no child and writes no retirement claim.
      let result;
      try {
        result = await runCommand(executable, args, { cwd, env, timeout, signal: controller.signal });
      } catch (error) {
        return persistUnknownRetirement(output, error, options.writeFile);
      }
      let boundaryError = null;
      try {
        watch.assertRunning();
      } catch (error) {
        boundaryError = error;
      }
      return persistRetiredResult(output, result, { segment, boundaryError, writeFile: options.writeFile });
    },
  };
}
