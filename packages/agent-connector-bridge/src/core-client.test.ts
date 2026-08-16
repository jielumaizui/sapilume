import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUNTIME_DESCRIPTOR_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { AgentConnectorCoreClient, CoreClientError } from './core-client.js';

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
});
