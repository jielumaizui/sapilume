import { describe, expect, it } from 'vitest';
import { parseWindowsChildProcessMemory, residentBytes } from './process-memory.js';

describe('cross-platform process memory owner', () => {
  it('parses one or many Windows CIM rows and filters the exact worker command', () => {
    expect(
      parseWindowsChildProcessMemory(
        JSON.stringify([
          { ProcessId: 12, WorkingSetSize: 4096, CommandLine: 'node context-worker-entry.js' },
          { ProcessId: 13, WorkingSetSize: 8192, CommandLine: 'node unrelated.js' },
        ]),
        'context-worker-entry.js',
      ),
    ).toEqual([{ pid: 12, rssBytes: 4096 }]);
    expect(
      parseWindowsChildProcessMemory(
        JSON.stringify({ ProcessId: 14, WorkingSetSize: 1024, CommandLine: 'context-worker-entry.js' }),
        'context-worker-entry.js',
      ),
    ).toEqual([{ pid: 14, rssBytes: 1024 }]);
  });

  it('measures the current process without a platform skip', async () => {
    await expect(residentBytes(process.pid)).resolves.toBeGreaterThan(0);
  });
});
