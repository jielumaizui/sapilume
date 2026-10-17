import { spawn } from 'node:child_process';

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const failure = (code, message) => Object.assign(new Error(message), { code });

function groupExists(pid) {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

async function stopGroup(child, isClosed) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (isClosed() && !groupExists(child.pid)) return;
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    const deadline = Date.now() + 2000;
    do {
      if (isClosed() && !groupExists(child.pid)) return;
      await pause(25);
    } while (Date.now() < deadline);
  }
  throw new Error(`macOS native process group ${child.pid} did not stop`);
}

/** A native preparation/version command owns its POSIX descendants until all output closes. */
export async function runMacosNativeCommand(executable, args, { cwd, env, timeout, signal }) {
  if (process.platform === 'win32') throw new Error('macOS native process ownership requires POSIX process groups');
  if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new Error('native command deadline must be positive');
  if (signal?.aborted) return { status: null, error: failure('ABORT_ERR', 'native command interrupted'), stdout: '', stderr: '' };
  const child = spawn(executable, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let closed = false;
  let complete;
  const done = new Promise((resolve) => {
    complete = resolve;
  });
  child.once('close', () => {
    closed = true;
  });
  child.once('error', (error) => complete({ status: null, error }));
  child.once('exit', (status, exitSignal) => complete({ status, signal: exitSignal }));
  const stdout = [];
  const stderr = [];
  let bytes = 0;
  const collect = (target) => (chunk) => {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) complete({ status: null, error: failure('ENOBUFS', 'native command output exceeds 1 MiB') });
    else target.push(chunk);
  };
  child.stdout.on('data', collect(stdout));
  child.stderr.on('data', collect(stderr));
  const interrupt = () => complete({ status: null, error: failure('ABORT_ERR', 'native command interrupted') });
  signal?.addEventListener('abort', interrupt, { once: true });
  const timer = setTimeout(() => complete({ status: null, error: failure('ETIMEDOUT', `native command exceeded ${timeout}ms`) }), timeout);
  const outcome = await done;
  clearTimeout(timer);
  signal?.removeEventListener('abort', interrupt);
  try {
    await stopGroup(child, () => closed);
  } catch (cleanupError) {
    const primary = outcome.error ?? (outcome.status !== 0 ? new Error(`native command exited ${outcome.status}`) : undefined);
    if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'native command and process cleanup failed');
    throw cleanupError;
  }
  return { ...outcome, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
}

export async function runMacosRealWithCleanup(action, cleanup) {
  let primary;
  let result;
  try {
    result = await action();
  } catch (error) {
    primary = error;
  }
  try {
    await cleanup();
  } catch (error) {
    if (primary !== undefined) throw new AggregateError([primary, error], 'macOS-real execution and cleanup failed');
    throw error;
  }
  if (primary !== undefined) throw primary;
  return result;
}
