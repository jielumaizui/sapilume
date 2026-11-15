import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { bindResidentReader } from './resident-reader.js';

interface NativeReader {
  snapshot(pid?: unknown, birth?: unknown): { residentBytes: number; birthToken: bigint; exitToken: bigint };
}

const children: { child: ChildProcessWithoutNullStreams; closed: Promise<void> }[] = [];

async function fixture(stopped: boolean): Promise<ChildProcessWithoutNullStreams> {
  const child = spawn(process.execPath, [
    '-e',
    `process.stdout.write('READY\\n'); ${stopped ? "process.kill(process.pid,'SIGSTOP');" : ''} setInterval(()=>{},1000);`,
  ]);
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  children.push({ child, closed });
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.off('error', failed);
      child.off('close', exited);
      child.stdout.off('data', data);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const failed = (error: Error) => finish(error);
    const exited = () => finish(new Error('RSS fixture closed before READY'));
    let output = '';
    const data = (bytes: Buffer) => {
      output += bytes.toString();
      if (output.includes('READY\n')) finish();
    };
    const timer = setTimeout(() => finish(new Error('RSS fixture READY timeout')), 5_000);
    child.once('error', failed);
    child.once('close', exited);
    child.stdout.on('data', data);
  });
  return child;
}

afterEach(async () => {
  const failures: unknown[] = [];
  for (const { child, closed } of children.splice(0)) {
    let timer: NodeJS.Timeout | undefined;
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        child.kill('SIGCONT');
        timer = setTimeout(() => child.kill('SIGKILL'), 1_000);
      }
      await closed;
      if (child.pid !== undefined) expect(() => process.kill(child.pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    } catch (error) {
      failures.push(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'RSS fixture cleanup failed');
});

describe.skipIf(process.platform !== 'darwin')('Darwin external RSS native owner', () => {
  it('reads the stopped external child in the same bytes as ps and rejects a different birth', async () => {
    const child = await fixture(true);
    const ps = execFileSync('/bin/ps', ['-o', 'rss=,stat=', '-p', String(child.pid)], { encoding: 'utf8', timeout: 5_000 })
      .trim()
      .split(/\s+/u);
    expect(ps[1]).toMatch(/^T/u);
    const native = createRequire(import.meta.url)('./build/Release/resident_reader.node') as NativeReader;
    const actual = native.snapshot(child.pid);
    expect(actual.birthToken).toBeGreaterThan(0n);
    expect(actual.exitToken).toBe(0n);
    expect(actual.residentBytes).toBe(Number(ps[0]) * 1024);
    const reader = bindResidentReader(child);
    expect(reader.birthToken).toBe(actual.birthToken);
    await expect(reader.read()).resolves.toBe(actual.residentBytes);
    expect(() => native.snapshot(child.pid, actual.birthToken + 1n)).toThrow(expect.objectContaining({ code: 'ERR_RSS_IDENTITY' }));
    reader.dispose();
  });

  it('rejects cancellation, exited child, and disposal without a cached or zero RSS', async () => {
    const child = await fixture(false);
    const reader = bindResidentReader(child);
    await expect(reader.read()).resolves.toBeGreaterThan(0);
    const reason = new Error('test cancellation');
    await expect(reader.read(AbortSignal.abort(reason))).rejects.toMatchObject({ cause: reason });
    await expect(reader.readTree(AbortSignal.abort(reason))).rejects.toMatchObject({ cause: reason });
    child.kill('SIGTERM');
    await children.find((entry) => entry.child === child)!.closed;
    await expect(reader.read()).rejects.toThrow('identity ended');
    await expect(reader.readTree()).rejects.toThrow('identity ended');
    const native = createRequire(import.meta.url)('./build/Release/resident_reader.node') as NativeReader;
    expect(() => native.snapshot(child.pid, reader.birthToken)).toThrow(expect.objectContaining({ code: 'ERR_RSS_NATIVE', errno: 3 }));
    reader.dispose();
    await expect(reader.read()).rejects.toThrow('disposed');
    await expect(reader.readTree()).rejects.toThrow('disposed');
  });

  it('rejects invalid native PID and token values rather than narrowing or truncating them', () => {
    const native = createRequire(import.meta.url)('./build/Release/resident_reader.node') as NativeReader;
    for (const pid of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, '1']) {
      expect(() => native.snapshot(pid)).toThrow(expect.objectContaining({ code: 'ERR_RSS_PID' }));
    }
    for (const token of [undefined, '1', 0n, -1n, 18446744073709551616n]) {
      expect(() => native.snapshot(process.pid, token)).toThrow(expect.objectContaining({ code: 'ERR_RSS_BIRTH' }));
    }
  });
});
