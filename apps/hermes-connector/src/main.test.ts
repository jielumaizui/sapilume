import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const mainPath = join(here, '..', 'dist', 'main.js');
const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

interface BridgeRun {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly stdout: string;
}

function runBridge(stdin: string): Promise<BridgeRun> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [mainPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', rejectRun);
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && error.code !== 'EOF') rejectRun(error);
    });
    child.once('close', (exitCode) => {
      resolveRun({
        exitCode,
        stderr: Buffer.concat(stderr).toString('utf8'),
        stdout: Buffer.concat(stdout).toString('utf8'),
      });
    });
    child.stdin.end(stdin);
  });
}

function gapRequest(dataDir: string): string {
  return JSON.stringify({
    action: 'gap',
    data_dir: dataDir,
    installation_id_path: join(dataDir, 'installation-id'),
    native_session_id: 'native-session-1',
    error_code: 'HERMES_TEST_GAP',
  });
}

describe('Hermes bridge process', () => {
  it('executes a valid content-free gap request through the production entrypoint', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-hermes-main-'));
    roots.push(dataDir);

    const run = await runBridge(gapRequest(dataDir));

    expect({ exitCode: run.exitCode, response: JSON.parse(run.stdout) }).toEqual({ exitCode: 0, response: { ok: true } });
    expect(run.stderr).toBe('');
  });

  it('returns the strict error envelope and nonzero status for malformed JSON', async () => {
    const run = await runBridge('not-json');

    expect({ exitCode: run.exitCode, response: JSON.parse(run.stdout) }).toEqual({
      exitCode: 1,
      response: { ok: false, error_code: 'HERMES_BRIDGE_REQUEST_INVALID' },
    });
    expect(run.stderr).toBe('HERMES_BRIDGE_OPERATION_FAILED\n');
  });

  it('bounds stdin before parsing it', async () => {
    const run = await runBridge('x'.repeat(9 * 1024 * 1024));

    expect({ exitCode: run.exitCode, response: JSON.parse(run.stdout) }).toEqual({
      exitCode: 1,
      response: { ok: false, error_code: 'HERMES_BRIDGE_REQUEST_INVALID' },
    });
    expect(run.stderr).toBe('HERMES_BRIDGE_OPERATION_FAILED\n');
  });
});

it('writes one bounded CLI response for an invalid native request', async () => {
  const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const output: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encodingOrCallback, callback) => {
    output.push(String(chunk));
    const completed = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
    completed?.();
    return true;
  });
  Object.defineProperty(process, 'stdin', {
    configurable: true,
    value: Readable.from([Buffer.from(JSON.stringify({ action: 'gap', data_dir: 'relative' }))]),
  });
  try {
    await import('./main.js');
    await vi.waitFor(() => expect(output).toEqual(['{"ok":false,"error_code":"HERMES_BRIDGE_REQUEST_INVALID"}\n']));
  } finally {
    Object.defineProperty(process, 'stdin', originalStdin);
    write.mockRestore();
  }
});
