import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CODEX_INSTALLATION_ID_MAX_BYTES } from './codex-probe-support.js';
import { WindowsCodexProbe } from './windows-codex-probe.js';

const directories: string[] = [];
const WRITER_HOLDER_SOURCE = [
  "import { closeSync, openSync } from 'node:fs';",
  "const fd=openSync(process.argv[1],'r+');",
  "process.stdout.write('READY\\n');",
  "process.stdin.once('data',()=>{closeSync(fd);});",
  'process.stdin.resume();',
].join(' ');
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

async function holdWritableFile(path: string): Promise<{ readonly child: ChildProcess; readonly release: () => Promise<void> }> {
  const writerArguments = ['--input-type=module', '--eval', WRITER_HOLDER_SOURCE, path];
  const child = spawn(process.execPath, writerArguments, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const closed = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`writer holder exited ${code}`))));
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('writer holder readiness timed out')), 5_000);
    child.stdout?.once('data', (chunk: Buffer) => {
      clearTimeout(timer);
      if (chunk.toString('utf8').includes('READY')) resolve();
      else reject(new Error('writer holder returned invalid readiness output'));
    });
    child.once('error', reject);
  });
  return {
    child,
    release: async () => {
      child.stdin?.end('release');
      await closed;
    },
  };
}

describe('Windows Codex probe', () => {
  it('reports native CLI identity and keeps desktop absent without inventing a Windows app', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-windows-codex-probe-'));
    directories.push(home);
    const codexHome = join(home, '.codex');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, 'installation_id'), 'windows-installation\n');

    await expect(
      new WindowsCodexProbe(1_000, home, codexHome, async () => ({
        versionOutput: 'codex-cli 0.147.0',
        error: null,
      })).probeCodex(),
    ).resolves.toMatchObject({
      cli: { version: '0.147.0', error: null },
      desktop: { version: null, error: null },
      codexInstallationId: 'windows-installation',
    });
  });

  it('distinguishes a missing CLI from a failed or malformed probe', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-windows-codex-probe-'));
    directories.push(home);
    const missing = new WindowsCodexProbe(1_000, home, join(home, '.codex'), async () => ({
      versionOutput: null,
      error: null,
    }));
    expect((await missing.probeCodex()).cli).toEqual({ version: null, error: null });

    const failed = new WindowsCodexProbe(1_000, home, join(home, '.codex'), async () => ({
      versionOutput: null,
      error: 'PowerShell failed',
    }));
    expect((await failed.probeCodex()).cli).toEqual({
      version: null,
      error: 'PowerShell failed',
    });
  });

  it('bounds installation identity bytes and rejects non-regular, linked, or invalid UTF-8 leaves without content disclosure', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-windows-codex-probe-'));
    directories.push(home);
    const codexHome = join(home, '.codex');
    mkdirSync(codexHome, { recursive: true });
    const identityPath = join(codexHome, 'installation_id');
    const probe = () => new WindowsCodexProbe(1_000, home, codexHome, async () => ({ versionOutput: 'codex-cli 0.147.0', error: null })).probeCodex();

    writeFileSync(identityPath, 'x'.repeat(CODEX_INSTALLATION_ID_MAX_BYTES));
    expect((await probe()).codexInstallationId).toHaveLength(CODEX_INSTALLATION_ID_MAX_BYTES);
    writeFileSync(identityPath, `private-${'x'.repeat(CODEX_INSTALLATION_ID_MAX_BYTES)}`);
    const oversized = await probe();
    expect(oversized.codexInstallationId).toBeNull();
    expect(oversized.codexInstallationIdError).toContain('CODEX_PROFILE_LEAF_INVALID');
    expect(oversized.codexInstallationIdError).not.toContain('private');

    rmSync(identityPath);
    mkdirSync(identityPath);
    expect((await probe()).codexInstallationIdError).toContain('CODEX_PROFILE_LEAF_INVALID');
    rmSync(identityPath, { recursive: true });
    const target = join(home, 'private-identity');
    writeFileSync(target, 'private-linked-identity');
    symlinkSync(target, identityPath);
    const linked = await probe();
    expect(linked.codexInstallationIdError).toContain('CODEX_PROFILE_LEAF_INVALID');
    expect(linked.codexInstallationIdError).not.toContain('private-linked-identity');

    rmSync(identityPath);
    writeFileSync(identityPath, Buffer.from([0xff]));
    expect((await probe()).codexInstallationIdError).toBe('CODEX_PROFILE_LEAF_INVALID:INVALID_UTF8');
  });

  it.runIf(process.platform === 'win32')('fails the installation identity read closed while the same file has a writer', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-windows-codex-probe-writer-'));
    directories.push(home);
    const codexHome = join(home, '.codex');
    mkdirSync(codexHome, { recursive: true });
    const identityPath = join(codexHome, 'installation_id');
    writeFileSync(identityPath, 'stable-identity\n');
    const holder = await holdWritableFile(identityPath);
    const probe = () => new WindowsCodexProbe(1_000, home, codexHome, async () => ({ versionOutput: 'codex-cli 0.147.0', error: null })).probeCodex();
    try {
      expect((await probe()).codexInstallationIdError).toContain('CODEX_PROFILE_LEAF_INVALID');
    } finally {
      await holder.release();
    }
    expect((await probe()).codexInstallationId).toBe('stable-identity');
  });

  it.skipIf(process.platform !== 'win32')('runs the real content-free Windows CLI probe', async () => {
    const result = await new WindowsCodexProbe(5_000).probeCodex();
    expect(result.cli.version === null || /^\d+\.\d+\.\d+$/.test(result.cli.version)).toBe(true);
  });
});
