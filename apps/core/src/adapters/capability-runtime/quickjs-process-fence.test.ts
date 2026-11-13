import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, fstatSync, linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { describe, expect, it } from 'vitest';
import { runBoundedChildProcess } from '../../composition/bounded-child-process.js';
import { acquireInstallationLifecycleLock } from '../../composition/installation-lifecycle-lock.js';
import { nativeLockDurability } from '../../composition/native-lock-durability.js';
import { repoRootDir } from '../../composition/paths.js';
import { capabilityRuntimePlatformSupported, QuickJsCapabilityRuntime } from './quickjs-runtime.js';

const addon = join(repoRootDir, 'packages/agent-connector-bridge/build/Release/secure_files.node');
const programme = {
  purpose: 'COMPUTE' as const,
  executionId: '00000000-0000-4000-8000-000000000001',
  inputJson: '{}',
  sourceUtf8: 'function transform(){return 1;}',
  referenceTime: 0,
  seed: 1,
};
const root = () => realpathSync.native(mkdtempSync(join(tmpdir(), 'sapilume-process-fence-')));
async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  child.kill('SIGKILL');
  await closed;
}

describe.runIf(capabilityRuntimePlatformSupported)('QuickJS process lifetime fence', () => {
  it('retains exclusion through the actual supervisor descriptor inheritance until exit and close', async () => {
    const directory = root();
    const path = join(directory, 'capability-runtime.fence');
    const fd = secureNativeFiles.acquireProcessFence(path)!;
    try {
      expect(fstatSync(fd).size).toBe(0);
      expect(secureNativeFiles.acquireProcessFence(path)).toBe(null);
      const result = await runBoundedChildProcess({
        command: process.execPath,
        arguments: [
          '-e',
          `const fs=require('node:fs'); const native=require(process.argv[1]);
            if(fs.fstatSync(3).size!==0||native.acquireProcessFence(process.argv[2])!==null)process.exit(2);`,
          addon,
          path,
        ],
        cwd: directory,
        environment: {},
        stdin: null,
        deadlineMs: 2000,
        stdoutLimitBytes: 128,
        stderrLimitBytes: 1024,
        terminationConfirmationMs: 500,
        inheritedDescriptor: fd,
      });
      expect(result).toMatchObject({ status: 'COMPLETED', exitCode: 0, signal: null });
      expect(secureNativeFiles.acquireProcessFence(path)).toBe(null);
    } finally {
      closeSync(fd);
      const released = secureNativeFiles.acquireProcessFence(path);
      expect(released).not.toBe(null);
      if (released !== null) closeSync(released);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['SPAWNED', 'READY'] as const)('excludes a restarted runtime after parent death at %s, including before child JS/registration', async (cut) => {
    const directory = root();
    const path = join(directory, 'capability-runtime.fence');
    const childProgram = `const fs=require('node:fs');if(fs.fstatSync(4).size!==0)process.exit(2);
      process.on('disconnect',()=>{});if(process.connected)process.send('READY',()=>{});setInterval(()=>{},1000);`;
    const parentProgram = `const {spawn}=require('node:child_process');
      const fd=require(process.argv[1]).acquireProcessFence(process.argv[2]);if(fd===null)process.exit(3);
      const child=spawn(process.execPath,['-e',process.argv[3]],{stdio:['ignore','ignore','ignore','ipc',fd]});
      child.on('spawn',()=>process.send({stage:'SPAWNED',pid:child.pid}));
      child.on('message',()=>process.send({stage:'READY',pid:child.pid}));setInterval(()=>{},1000);`;
    const parent = spawn(process.execPath, ['-e', parentProgram, addon, path, childProgram], { cwd: directory, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let pid: number | null = null;
    let runtime: QuickJsCapabilityRuntime | undefined;
    try {
      const message = await new Promise<{ stage: string; pid: number }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('fence parent did not reach crash cut')), 2000);
        parent.on('message', (value: { stage: string; pid: number }) => {
          pid = value.pid;
          if (value.stage === cut) {
            clearTimeout(timer);
            resolve(value);
          }
        });
        parent.once('error', reject);
      });
      expect(message.stage).toBe(cut);
      await terminate(parent);
      runtime = new QuickJsCapabilityRuntime(directory);
      let recovered = false;
      expect(
        runtime.withIdleChildFence(() => {
          recovered = true;
        }),
      ).toBe(false);
      expect(recovered).toBe(false);
      await expect(new QuickJsCapabilityRuntime(directory).quiesce()).rejects.toThrow('CAPABILITY_CHILD_TERMINATION_UNCONFIRMED');
      expect(() => acquireInstallationLifecycleLock(join(directory, 'control'), 'INSTALLER', nativeLockDurability)).toThrow(
        'CAPABILITY_CHILD_TERMINATION_UNCONFIRMED',
      );
      expect(await runtime.execute(programme)).toMatchObject({ status: 'FAILED', code: 'RUNTIME_BUSY', elapsedMs: 0 });
      process.kill(message.pid, 'SIGKILL');
      pid = null;
      let proof: number | null = null;
      for (let attempt = 0; attempt < 100 && proof === null; attempt += 1) {
        proof = secureNativeFiles.acquireProcessFence(path);
        if (proof === null) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(proof).not.toBe(null);
      if (proof !== null) closeSync(proof);
      const installer = acquireInstallationLifecycleLock(join(directory, 'control'), 'INSTALLER', nativeLockDurability);
      installer.release();
      expect(
        runtime.withIdleChildFence(() => {
          recovered = true;
        }),
      ).toBe(true);
      expect(recovered).toBe(true);
      expect(await runtime.execute(programme)).toMatchObject({ status: 'COMPLETED', outputJson: '1' });
    } finally {
      await terminate(parent);
      if (pid !== null) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      await runtime?.quiesce();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not translate corrupt, linked, directory, or unavailable paths into idle/death proof', () => {
    const directory = root();
    const path = join(directory, 'capability-runtime.fence');
    try {
      writeFileSync(path, 'not a fence');
      expect(() => secureNativeFiles.acquireProcessFence(path)).toThrow();
      expect(() => secureNativeFiles.acquireProcessFence(directory)).toThrow();
      rmSync(path);
      writeFileSync(path, '');
      linkSync(path, join(directory, 'linked'));
      expect(() => secureNativeFiles.acquireProcessFence(path)).toThrow();
      rmSync(join(directory, 'linked'));
      if (process.platform !== 'win32') {
        symlinkSync(path, join(directory, 'alias'));
        expect(() => secureNativeFiles.acquireProcessFence(join(directory, 'alias'))).toThrow();
      }
      expect(() => secureNativeFiles.acquireProcessFence(join(directory, 'missing', 'fence'))).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
