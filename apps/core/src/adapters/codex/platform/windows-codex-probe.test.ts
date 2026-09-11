import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CODEX_INSTALLATION_ID_MAX_BYTES } from './codex-probe-support.js';
import { WindowsCodexProbe } from './windows-codex-probe.js';
import { TestProcessResourceOwner } from '../../../test-support/test-process-resource-owner.js';
import { productionResourceCleanupPolicy } from '../../../support/resource-cleanup.js';

const directories: string[] = [];
const writerOwner = new TestProcessResourceOwner();
const WRITER_HOLDER_SOURCE = [
  "import { closeSync, openSync } from 'node:fs';",
  "const fd=openSync(process.argv[1],'r+');",
  "process.stdout.write('READY\\n');",
  "process.stdin.once('data',()=>{closeSync(fd);});",
  'process.stdin.resume();',
].join(' ');
afterEach(async () => {
  const failures: unknown[] = [];
  try {
    await writerOwner.close();
  } catch (error) {
    failures.push(error);
  }
  try {
    productionResourceCleanupPolicy.run(
      'Codex probe directories cleanup failed',
      directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
    );
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Codex probe fixture cleanup failed');
});

async function holdWritableFile(path: string): Promise<{ readonly child: ChildProcess; readonly release: () => Promise<void> }> {
  const writerArguments = ['--input-type=module', '--eval', WRITER_HOLDER_SOURCE, path];
  const child = writerOwner.trackChild(spawn(process.execPath, writerArguments, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }));
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.off('error', finish);
      child.off('close', onClose);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onData = (chunk: Buffer) =>
      finish(chunk.toString('utf8').includes('READY') ? undefined : new Error('writer holder returned invalid readiness output'));
    const onClose = () => finish(new Error('writer holder closed before readiness'));
    const timer = setTimeout(() => finish(new Error('writer holder readiness timed out')), 5_000);
    child.stdout?.once('data', onData);
    child.once('error', finish);
    child.once('close', onClose);
  });
  return {
    child,
    release: async () => {
      child.stdin?.end('release');
      if (!(await writerOwner.waitForChildClose(child, 5_000))) throw new Error('writer holder close timed out');
      if (child.exitCode !== 0) throw new Error(`writer holder exited ${child.exitCode}`);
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
    const home = mkdtempSync(join(tmpdir(), 'sapilume-windows-codex-real-probe-'));
    directories.push(home);
    const codexHome = join(home, '.codex');
    mkdirSync(codexHome);
    try {
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('CODEX_HOME', codexHome);
      const result = await new WindowsCodexProbe(5_000, home, codexHome).probeCodex();
      expect(result.cli.error).toBeNull();
      expect(result.cli.version === null || /^\d+\.\d+\.\d+$/.test(result.cli.version)).toBe(true);
      expect(result.codexInstallationId).toBeNull();
      expect(result.ideExtensionDetected).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
