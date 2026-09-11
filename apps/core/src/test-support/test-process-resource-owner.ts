import { execFileSync, type ChildProcess } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { RUNTIME_DESCRIPTOR_FILENAME, RuntimeDescriptorSchema, type RuntimeDescriptor } from '@sapilume/contracts/runtime-descriptor';
import { verifyCoreLiveness } from '../support/core-liveness.js';

const pause = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function processStartIdentity(pid: number): string | null {
  try {
    const identity = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 1_000,
    }).trim();
    return identity.length === 0 ? null : identity;
  } catch {
    return null;
  }
}

function sameRuntimeIdentity(left: RuntimeDescriptor, right: RuntimeDescriptor): boolean {
  return (
    left.schemaVersion === right.schemaVersion &&
    left.runtimeId === right.runtimeId &&
    left.installationId === right.installationId &&
    left.bootstrapCredentialAccount === right.bootstrapCredentialAccount &&
    left.pid === right.pid &&
    left.port === right.port &&
    left.canonicalUrl === right.canonicalUrl &&
    left.startedAtMs === right.startedAtMs
  );
}

function listenerIsClosed(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (closed: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(closed);
    };
    socket.setTimeout(100, () => finish(false));
    socket.once('connect', () => finish(false));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish(error.code === 'ECONNREFUSED');
    });
  });
}

async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await condition()) return true;
    await pause(25);
  } while (Date.now() < deadline);
  return condition();
}

/** Owns every child and detached runtime created by one isolated test. */
export class TestProcessResourceOwner {
  private readonly children = new Map<
    ChildProcess,
    {
      readonly isClosed: () => boolean;
      readonly processGroupId: number | null;
    }
  >();
  private readonly runtimeDataDirs = new Set<string>();

  trackChild<T extends ChildProcess>(child: T, ownsProcessGroup = false): T {
    if (ownsProcessGroup && process.platform === 'win32') {
      throw new Error('POSIX process-group ownership is unavailable on Windows');
    }
    let closed = false;
    let exited = false;
    const ownedIpcChannel = process.platform === 'win32' && child.connected;
    const done = () => {
      closed = true;
    };
    child.once('exit', () => {
      exited = true;
      if (process.platform !== 'win32') done();
    });
    child.once('close', done);
    child.once('error', () => {
      if (process.platform !== 'win32') done();
    });
    this.children.set(child, {
      isClosed: () => closed || (ownedIpcChannel && exited && !child.connected && (child.pid === undefined || !processExists(child.pid))),
      processGroupId: ownsProcessGroup ? (child.pid ?? null) : null,
    });
    return child;
  }

  trackRuntime(dataDir: string): void {
    this.runtimeDataDirs.add(dataDir);
  }

  async waitForChildClose(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    const resource = this.children.get(child);
    if (resource === undefined) return true;
    return waitUntil(() => {
      return resource.isClosed() && (resource.processGroupId === null || !processExists(-resource.processGroupId));
    }, timeoutMs);
  }

  private signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
    const groupId = this.children.get(child)?.processGroupId;
    try {
      if (groupId === null || groupId === undefined) child.kill(signal);
      else process.kill(-groupId, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }

  async stopChild(child: ChildProcess): Promise<void> {
    const resource = this.children.get(child);
    if (resource === undefined) return;
    const closed = resource.isClosed() && (resource.processGroupId === null || !processExists(-resource.processGroupId));
    if (!closed) {
      this.signalChild(child, 'SIGTERM');
      if (!(await this.waitForChildClose(child, 2_000))) {
        this.signalChild(child, 'SIGKILL');
        if (!(await this.waitForChildClose(child, 2_000))) {
          throw new Error(`test child ${child.pid ?? 'unknown'} did not close`);
        }
      }
    }
    this.children.delete(child);
  }

  private readRuntime(dataDir: string): RuntimeDescriptor | null {
    try {
      return RuntimeDescriptorSchema.parse(JSON.parse(readFileSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME), 'utf8')) as unknown);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(`owned test runtime descriptor is invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async runtimeIsQuiescent(dataDir: string, descriptor: RuntimeDescriptor): Promise<boolean> {
    const current = this.readRuntime(dataDir);
    if (current !== null && !sameRuntimeIdentity(current, descriptor)) {
      throw new Error(`owned test runtime ${descriptor.runtimeId} was replaced by ${current.runtimeId}`);
    }
    return !processExists(descriptor.pid) && current === null && (await listenerIsClosed(descriptor.port));
  }

  private async proveRuntimeIdentity(dataDir: string, descriptor: RuntimeDescriptor): Promise<string> {
    const processIdentity = processStartIdentity(descriptor.pid);
    if (processIdentity === null) {
      throw new Error(`owned test runtime ${descriptor.runtimeId} process is absent`);
    }
    await verifyCoreLiveness({
      port: descriptor.port,
      runtimeId: descriptor.runtimeId,
      timeoutMs: 1_000,
    });
    const current = this.readRuntime(dataDir);
    if (current === null || !sameRuntimeIdentity(current, descriptor)) {
      throw new Error(`owned test runtime ${descriptor.runtimeId} identity changed before shutdown`);
    }
    if (processStartIdentity(descriptor.pid) !== processIdentity) {
      throw new Error(`owned test runtime ${descriptor.runtimeId} PID was reused before shutdown`);
    }
    return processIdentity;
  }

  async stopRuntime(dataDir: string): Promise<void> {
    let descriptor = this.readRuntime(dataDir);
    if (descriptor === null) {
      await waitUntil(() => {
        descriptor = this.readRuntime(dataDir);
        return descriptor !== null;
      }, 250);
      if (descriptor === null) {
        this.runtimeDataDirs.delete(dataDir);
        return;
      }
    }
    const ownedDescriptor = descriptor;
    if (ownedDescriptor === null) {
      throw new Error('owned test runtime descriptor disappeared during discovery');
    }

    if (!processExists(ownedDescriptor.pid)) {
      if (!(await listenerIsClosed(ownedDescriptor.port))) {
        throw new Error(`owned test runtime ${ownedDescriptor.runtimeId} PID is absent but port is occupied`);
      }
      const stale = this.readRuntime(dataDir);
      if (stale !== null && sameRuntimeIdentity(stale, ownedDescriptor)) {
        rmSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME));
      }
      if (!(await this.runtimeIsQuiescent(dataDir, ownedDescriptor))) {
        throw new Error(`owned test runtime ${ownedDescriptor.runtimeId} left a stale descriptor`);
      }
      this.runtimeDataDirs.delete(dataDir);
      return;
    }

    const processIdentity = await this.proveRuntimeIdentity(dataDir, ownedDescriptor);
    try {
      process.kill(ownedDescriptor.pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    if (await waitUntil(() => this.runtimeIsQuiescent(dataDir, ownedDescriptor), 5_000)) {
      this.runtimeDataDirs.delete(dataDir);
      return;
    }

    const afterTermIdentity = processStartIdentity(ownedDescriptor.pid);
    if (afterTermIdentity !== null) {
      if (afterTermIdentity !== processIdentity) {
        throw new Error(`owned test runtime ${ownedDescriptor.runtimeId} PID was reused after SIGTERM`);
      }
      try {
        process.kill(ownedDescriptor.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    const stopped = await waitUntil(async () => !processExists(ownedDescriptor.pid) && (await listenerIsClosed(ownedDescriptor.port)), 5_000);
    if (!stopped) throw new Error(`owned test runtime ${ownedDescriptor.runtimeId} did not stop`);

    const stale = this.readRuntime(dataDir);
    if (stale !== null && sameRuntimeIdentity(stale, ownedDescriptor)) {
      rmSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME));
    }
    if (!(await this.runtimeIsQuiescent(dataDir, ownedDescriptor))) {
      throw new Error(`owned test runtime ${ownedDescriptor.runtimeId} did not become quiescent`);
    }
    this.runtimeDataDirs.delete(dataDir);
  }

  async close(): Promise<void> {
    const failures: unknown[] = [];
    for (const child of [...this.children.keys()]) {
      try {
        await this.stopChild(child);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const dataDir of [...this.runtimeDataDirs]) {
      try {
        await this.stopRuntime(dataDir);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'TEST_PROCESS_RESOURCE_CLEANUP_FAILED');
    }
  }
}
