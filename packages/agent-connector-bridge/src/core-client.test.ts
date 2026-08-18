import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUNTIME_DESCRIPTOR_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import {
  AgentConnectorCoreClient,
  CoreClientError,
  withWindowsCoreStart,
} from './core-client.js';

describe('AgentConnectorCoreClient runtime descriptor boundary', () => {
  const directories: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects a symlinked descriptor before it can contact another runtime', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const target = join(dataDir, 'foreign-runtime.json');
    writeFileSync(target, '{}');
    symlinkSync(target, join(dataDir, RUNTIME_DESCRIPTOR_FILENAME));
    const credentialReader = vi.fn();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(AgentConnectorCoreClient.connect({ dataDir, credentialReader })).rejects.toMatchObject({
      code: 'CORE_RUNTIME_DESCRIPTOR_UNREADABLE',
    } satisfies Partial<CoreClientError>);
    expect(credentialReader).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('starts only the existing Windows task and accepts its fresh runtime descriptor', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const activateExisting = vi.fn(async () => {
      writeFileSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME), JSON.stringify({
        schemaVersion: 2,
        runtimeId: 'started-by-windows-task',
        installationId: 'test-installation',
        bootstrapCredentialAccount: 'test-account',
        pid: process.pid,
        parentPid: process.ppid,
        port: 23_117,
        canonicalUrl: 'http://sapilume.test:23117/',
        startedAtMs: 0,
      }));
      return true;
    });
    let operationCalls = 0;

    await expect(withWindowsCoreStart(
      { dataDir },
      async () => {
        operationCalls += 1;
        if (operationCalls === 1) {
          throw new CoreClientError('CORE_RUNTIME_DESCRIPTOR_MISSING', 'Core is not running');
        }
        return 'connected-after-task-start';
      },
      { activateExisting },
    )).resolves.toBe('connected-after-task-start');

    expect(activateExisting).toHaveBeenCalledTimes(1);
    expect(operationCalls).toBe(2);
  });

  it('does not retry through another owner when the Windows task is absent', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const activateExisting = vi.fn(async () => false);
    const operation = vi.fn(async () => {
      throw new CoreClientError('CORE_UNREACHABLE', 'Core is not reachable');
    });

    await expect(withWindowsCoreStart({ dataDir }, operation, { activateExisting })).rejects.toMatchObject({
      code: 'CORE_WINDOWS_TASK_MISSING',
    } satisfies Partial<CoreClientError>);

    expect(activateExisting).toHaveBeenCalledTimes(1);
    expect(operation).toHaveBeenCalledTimes(1);
  });
});
