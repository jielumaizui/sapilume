import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WindowsCodexProbe } from './windows-codex-probe.js';

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('Windows Codex probe', () => {
  it('reports native CLI identity and keeps desktop absent without inventing a Windows app', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-windows-codex-probe-'));
    directories.push(home);
    const codexHome = join(home, '.codex');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, 'installation_id'), 'windows-installation\n');

    await expect(new WindowsCodexProbe(
      1_000,
      home,
      codexHome,
      async () => ({ versionOutput: 'codex-cli 0.147.0', error: null }),
    ).probeCodex()).resolves.toMatchObject({
      cli: { version: '0.147.0', error: null },
      desktop: { version: null, error: null },
      codexInstallationId: 'windows-installation',
    });
  });

  it('distinguishes a missing CLI from a failed or malformed probe', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-windows-codex-probe-'));
    directories.push(home);
    const missing = new WindowsCodexProbe(
      1_000,
      home,
      join(home, '.codex'),
      async () => ({ versionOutput: null, error: null }),
    );
    expect((await missing.probeCodex()).cli).toEqual({ version: null, error: null });

    const failed = new WindowsCodexProbe(
      1_000,
      home,
      join(home, '.codex'),
      async () => ({ versionOutput: null, error: 'PowerShell failed' }),
    );
    expect((await failed.probeCodex()).cli).toEqual({
      version: null,
      error: 'PowerShell failed',
    });
  });

  it.skipIf(process.platform !== 'win32')('runs the real content-free Windows CLI probe', async () => {
    const result = await new WindowsCodexProbe(5_000).probeCodex();
    expect(result.cli.version === null || /^\d+\.\d+\.\d+$/.test(result.cli.version)).toBe(true);
  });
});
