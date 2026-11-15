import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { readCurrentResidentTree } from './resident-reader.js';

interface TreeSnapshot {
  residentBytes: number;
  childResidentBytes: number;
  totalResidentBytes: number;
  processCount: number;
  birthToken: bigint;
}
interface NativeReader {
  snapshot(pid: number): { residentBytes: number; birthToken: bigint };
  treeSnapshot(pid: number, birth?: bigint): TreeSnapshot;
}
const children: { child: ChildProcess; closed: Promise<void>; pids: number[] }[] = [];
const native = () => createRequire(import.meta.url)('./build/Release/resident_reader.node') as NativeReader;

async function fixture(count: number): Promise<(typeof children)[number]> {
  const leaf = `
    const memory = Buffer.alloc(8 * 1024 * 1024, 0x71);
    process.on('message', message => { if (message === 'close') process.disconnect(); });
    process.send({ready:true, bytes:memory.byteLength});
  `;
  const source = `
    const {spawn} = require('node:child_process');
    const children = []; let closing = false;
    const close = async () => {
      if (closing) return; closing = true;
      for (const entry of children) {
        if (entry.child.connected) entry.child.send('close');
      }
      await Promise.all(children.map(entry => entry.closed));
      process.disconnect();
    };
    process.on('message', message => { if(message === 'close') void close(); });
    process.on('SIGTERM', () => void close());
    const ready = [];
    for (let i = 0; i < ${count}; i++) {
      const child = spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}], {stdio:['ignore','ignore','inherit','ipc']});
      const closed = new Promise(resolve => child.once('close', resolve));
      children.push({child, closed});
      ready.push(new Promise((resolve, reject) => {
        child.once('message', resolve); child.once('error', reject);
        child.once('exit', () => reject(new Error('leaf exited before ready')));
      }));
    }
    Promise.all(ready).then(() => process.send({pids:children.map(entry => entry.child.pid)})).catch(() => void close());
  `;
  const child = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const entry = { child, closed: new Promise<void>((resolve) => child.once('close', () => resolve())), pids: [] as number[] };
  children.push(entry);
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.off('error', failed);
      child.off('close', exited);
      child.off('message', ready);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const failed = (error: Error) => finish(error);
    const exited = () => finish(new Error('tree fixture exited before readiness'));
    const ready = (message: unknown) => {
      if (typeof message !== 'object' || message === null || !('pids' in message) || !Array.isArray(message.pids)) return;
      if (message.pids.length !== count || !message.pids.every((pid) => Number.isSafeInteger(pid) && pid > 0)) return;
      entry.pids = message.pids as number[];
      finish();
    };
    const timer = setTimeout(() => finish(new Error('tree fixture readiness timeout')), 10_000);
    child.once('error', failed);
    child.once('close', exited);
    child.on('message', ready);
  });
  return entry;
}

afterEach(async () => {
  const failures: unknown[] = [];
  for (const entry of children.splice(0)) {
    let timer: NodeJS.Timeout | undefined;
    try {
      if (process.platform === 'darwin') {
        for (const pid of [...entry.pids, entry.child.pid!]) {
          try {
            process.kill(pid, 'SIGCONT');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
          }
        }
      }
      if (entry.child.connected) entry.child.send('close');
      timer = setTimeout(() => {
        failures.push(new Error('tree fixture did not retire within 5 seconds'));
        for (const pid of [...entry.pids, entry.child.pid!]) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failures.push(error);
          }
        }
      }, 5_000);
      await entry.closed;
      for (const pid of [...entry.pids, entry.child.pid!]) {
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      }
    } catch (error) {
      failures.push(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'tree fixture cleanup failed');
});

describe.skipIf(!['darwin', 'win32'].includes(process.platform))('owned process tree native RSS', () => {
  it('includes live owned children and preserves the original parent measurement', async () => {
    const entry = await fixture(2);
    const reader = native();
    const parent = reader.snapshot(entry.child.pid!);
    const tree = reader.treeSnapshot(entry.child.pid!, parent.birthToken);
    expect(tree.processCount).toBe(3);
    expect(tree.childResidentBytes).toBeGreaterThan(16 * 1024 * 1024);
    expect(tree.totalResidentBytes).toBe(tree.residentBytes + tree.childResidentBytes);
    expect(tree.birthToken).toBe(parent.birthToken);
    const ownTree = readCurrentResidentTree();
    expect(ownTree.birthToken).toBe(reader.snapshot(process.pid).birthToken);
    expect(ownTree.processCount).toBeGreaterThanOrEqual(4);
    expect(ownTree.childResidentBytes).toBeGreaterThan(16 * 1024 * 1024);
    expect(ownTree.totalResidentBytes).toBe(ownTree.residentBytes + ownTree.childResidentBytes);
    expect(() => reader.treeSnapshot(entry.child.pid!, parent.birthToken + 1n)).toThrow(expect.objectContaining({ code: 'ERR_RSS_IDENTITY' }));
  });

  it.skipIf(process.platform !== 'darwin')('matches the exact sum of frozen parent and child process RSS', async () => {
    const entry = await fixture(2);
    const pids = [entry.child.pid!, ...entry.pids];
    for (const pid of pids) process.kill(pid, 'SIGSTOP');
    const rows = execFileSync('/bin/ps', ['-o', 'pid=,rss=,stat=', '-p', pids.join(',')], { encoding: 'utf8', timeout: 5_000 })
      .trim()
      .split('\n')
      .map((row) => row.trim().split(/\s+/u));
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row[2]).toMatch(/^T/u);
    const tree = native().treeSnapshot(entry.child.pid!);
    const parentBytes = Number(rows.find((row) => Number(row[0]) === entry.child.pid)![1]) * 1024;
    expect(tree.residentBytes).toBe(parentBytes);
    expect(tree.totalResidentBytes).toBe(rows.reduce((sum, row) => sum + Number(row[1]) * 1024, 0));
    expect(tree.childResidentBytes).toBe(tree.totalResidentBytes - parentBytes);
  });

  it('rejects a tree exceeding the bound instead of truncating its memory', async () => {
    const entry = await fixture(32);
    expect(() => native().treeSnapshot(entry.child.pid!)).toThrow(expect.objectContaining({ code: 'ERR_RSS_TREE_BOUND' }));
  });
});
