import { describe, expect, it } from 'vitest';
import {
  readProcessRecord,
  parseWindowsProcessRecord,
  resolveCodexHostProcessIdentity,
  type ProcessRecord,
} from './codex-host-process.js';

function reader(records: readonly ProcessRecord[]) {
  return (pid: number) => records.find((record) => record.pid === pid) ?? null;
}

describe('Codex host process identity', () => {
  it.skipIf(process.platform === 'win32')('parses one real POSIX process record atomically', () => {
    const record = readProcessRecord(process.pid);

    expect(record).toMatchObject({ pid: process.pid });
    expect(record?.parentPid).toBeGreaterThan(1);
    expect(record?.startedAt).toMatch(/^\w{3} \w{3} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/);
    expect(record?.commandName.length).toBeGreaterThan(0);
  });

  it.skipIf(process.platform !== 'win32')('parses one real Windows process record atomically', () => {
    const record = readProcessRecord(process.pid);

    expect(record).toMatchObject({ pid: process.pid });
    expect(record?.parentPid).toBeGreaterThan(0);
    expect(record?.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(record?.commandName.length).toBeGreaterThan(0);
  });

  it('parses one Windows CIM record without command-line content', () => {
    expect(parseWindowsProcessRecord(JSON.stringify({
      pid: 123456,
      parentPid: 100000,
      startedAt: '2026-08-16T04:00:00.0000000Z',
      commandName: 'C:\\Tools\\codex.exe',
    }), 123456)).toEqual({
      pid: 123456,
      parentPid: 100000,
      startedAt: '2026-08-16T04:00:00.0000000Z',
      commandName: 'C:\\Tools\\codex.exe',
    });
    expect(() => parseWindowsProcessRecord('{}', 123456)).toThrow(
      'WINDOWS_PROCESS_RECORD_INVALID',
    );
  });

  it('accepts Codex as the direct parent when the Hook shell execs the bridge', () => {
    const read = reader([
      {
        pid: 300,
        parentPid: 1,
        startedAt: 'Wed Aug 6 05:20:00 2026',
        commandName: '/Applications/ChatGPT.app/Contents/Resources/codex',
      },
    ]);

    expect(resolveCodexHostProcessIdentity(300, read)).toEqual({
      pid: 300,
      startedAt: 'Wed Aug 6 05:20:00 2026',
    });
  });

  it('resolves the exact Codex grandparent without reading its command line', () => {
    const read = reader([
      { pid: 200, parentPid: 300, startedAt: 'shell-start', commandName: '/bin/zsh' },
      {
        pid: 300,
        parentPid: 1,
        startedAt: 'Wed Aug  6 05:20:00 2026',
        commandName: '/opt/codex/codex-aarch64-apple-darwin',
      },
    ]);

    expect(resolveCodexHostProcessIdentity(200, read)).toEqual({
      pid: 300,
      startedAt: 'Wed Aug  6 05:20:00 2026',
    });
  });

  it('rejects a non-Codex grandparent instead of watching an unrelated process', () => {
    const read = reader([
      { pid: 200, parentPid: 300, startedAt: 'shell-start', commandName: '/bin/zsh' },
      { pid: 300, parentPid: 1, startedAt: 'other-start', commandName: '/usr/bin/node' },
    ]);

    expect(resolveCodexHostProcessIdentity(200, read)).toBeNull();
  });

  it('does not accept an unrelated executable merely because its name contains codex', () => {
    const read = reader([
      {
        pid: 300,
        parentPid: 1,
        startedAt: 'other-start',
        commandName: '/usr/local/bin/mycodex-helper',
      },
    ]);

    expect(resolveCodexHostProcessIdentity(300, read)).toBeNull();
  });

  it('fails closed when either process record is unavailable', () => {
    expect(resolveCodexHostProcessIdentity(200, reader([]))).toBeNull();
    expect(
      resolveCodexHostProcessIdentity(
        200,
        reader([{ pid: 200, parentPid: 300, startedAt: 'shell', commandName: '/bin/zsh' }]),
      ),
    ).toBeNull();
  });
});
